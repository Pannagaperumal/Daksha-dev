/**
 * Small HTTP wrapper around the ingestion/retrieval graphs for the Daksha
 * app: accepts an uploaded PDF, image or text file and ingests it into the local Chroma vector
 * store, and answers chat questions scoped to a case/document.
 *
 * This talks to the compiled graphs directly (in-process) rather than going
 * through the `langgraph dev` server, which stays available separately for
 * LangGraph Studio debugging.
 */

import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import pdfParse from 'pdf-parse';
import { RecursiveCharacterTextSplitter } from 'langchain/text_splitter';

import { graph as ingestionGraph } from './ingestion_graph/graph.js';
import { makeRetriever, deleteDocumentVectors } from './shared/retrieval.js';
import { loadChatModel } from './shared/utils.js';
import { chatFetch, chatServer } from './shared/chatServer.js';
import { formatDocs } from './retrieval_graph/utils.js';
import { RESPONSE_SYSTEM_PROMPT } from './retrieval_graph/prompts.js';

const app = express();
const PORT = process.env.APP_SERVER_PORT || 2100;

app.use(
  cors({
    origin: (process.env.CORS_ALLOWED_ORIGINS || 'http://localhost:3000').split(
      ',',
    ),
  }),
);
app.use(express.json());

const upload = multer({
  limits: { fileSize: 10 * 1024 * 1024 },
});

function baseConfigurable(caseId?: string, documentId?: string) {
  return {
    retrieverProvider: 'chroma' as const,
    k: Number(process.env.RETRIEVAL_K) || 2,
    filterKwargs: {
      ...(caseId ? { case: String(caseId) } : {}),
      ...(documentId ? { document: String(documentId) } : {}),
    },
  };
}

// Reachability of the services this server depends on, for the UI's health panel.
async function up(
  url: string,
  headers?: Record<string, string>,
): Promise<{ up: boolean; ms: number }> {
  const t = Date.now();
  try {
    const ok = (
      await fetch(url, { headers, signal: AbortSignal.timeout(2000) })
    ).ok;
    return { up: ok, ms: Date.now() - t };
  } catch {
    return { up: false, ms: Date.now() - t };
  }
}
const llamaBase = (url: string) => url.replace(/\/v1\/?$/, '');

function chatUp() {
  try {
    const { baseURL, apiKey, gateway } = chatServer();
    return gateway
      ? up(`${baseURL}/models`, { Authorization: `Bearer ${apiKey}` }) // checks the key too
      : up(`${llamaBase(baseURL)}/health`);
  } catch {
    return { up: false, ms: 0 }; // a setting is missing, the chat says which one
  }
}

app.get('/health', async (_req, res) => {
  const visionUrl = process.env.LOCAL_VISION_URL;
  const [chroma, chat, embeddings, vision] = await Promise.all([
    up(`${process.env.CHROMA_URL || 'http://localhost:8200'}/api/v2/heartbeat`),
    chatUp(),
    up(
      `${llamaBase(process.env.LOCAL_EMBEDDINGS_URL || 'http://localhost:8082/v1')}/health`,
    ),
    visionUrl ? up(`${llamaBase(visionUrl)}/health`) : undefined, // optional: left out when not set up
  ]);
  res.json({ status: 'ok', services: { chroma, chat, embeddings, vision } });
});

const VISION_PROMPT = `Describe this image so it can be found by a text search later.
First copy all readable text exactly as written, including names, dates and amounts.
Then describe in a few sentences what the image shows. Do not guess at anything you cannot see.`;

// Images become text once, at upload, so search and chat treat them like any other document.
async function describeImage(file: Express.Multer.File): Promise<string> {
  const base = process.env.LOCAL_VISION_URL;
  if (!base) throw new Error('Vision model is not set up');
  const r = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(280000),
    body: JSON.stringify({
      model: 'local',
      temperature: 0,
      max_tokens: 1000,
      repeat_penalty: 1.1, // without these two, dense images send the small model into an endless loop
      repeat_last_n: 256,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image_url',
              image_url: {
                url: `data:${file.mimetype};base64,${file.buffer.toString('base64')}`,
              },
            },
            { type: 'text', text: VISION_PROMPT },
          ],
        },
      ],
    }),
  });
  if (!r.ok)
    throw new Error(`Vision model could not read the image: ${await r.text()}`);
  return (await r.json()).choices?.[0]?.message?.content ?? '';
}

async function extractText(file: Express.Multer.File): Promise<string> {
  if (file.mimetype.startsWith('image/')) return describeImage(file);
  if (file.mimetype.startsWith('text/')) return file.buffer.toString('utf8');
  // pdf-parse sometimes fails its first read of a valid file ("bad XRef entry") and succeeds on the second.
  const parsed = await pdfParse(file.buffer).catch(() => pdfParse(file.buffer));
  return parsed.text ?? '';
}

app.post('/ingest', upload.single('file'), async (req, res) => {
  try {
    const file = req.file;
    const {
      case: caseId,
      document: documentId,
      title,
    } = req.body as Record<string, string>;

    if (!file) {
      return res.status(400).json({ error: 'file is required' });
    }
    if (!caseId || !documentId) {
      return res.status(400).json({ error: 'case and document are required' });
    }

    const text = (await extractText(file)).trim();
    if (!text) {
      return res
        .status(422)
        .json({ error: 'Could not extract text from the file' });
    }

    const splitter = new RecursiveCharacterTextSplitter({
      chunkSize: 500,
      chunkOverlap: 60,
    });
    const chunks = await splitter.splitText(text);

    const docs = chunks.map((chunk) => ({
      pageContent: chunk,
      metadata: {
        case: String(caseId),
        document: String(documentId),
        title: title || file.originalname,
      },
    }));

    // Replace, don't append: makes retrying an ingest idempotent (no duplicate chunks).
    await deleteDocumentVectors(String(documentId));
    await ingestionGraph.invoke(
      { docs },
      {
        configurable: {
          ...baseConfigurable(),
          docsFile: '',
          useSampleDocs: false,
        },
      },
    );

    res.json({ status: 'ingested', chunks: docs.length });
  } catch (err) {
    console.error('ingest error', err);
    res.status(500).json({ error: (err as Error).message });
  }
});

app.delete('/documents/:id', async (req, res) => {
  try {
    await deleteDocumentVectors(req.params.id);
    res.json({ status: 'deleted' });
  } catch (err) {
    console.error('delete error', err);
    res.status(500).json({ error: (err as Error).message });
  }
});

// CHAT_CARDS=off disables rich cards entirely (no extra model call, plain UI).
const cardsOn = () =>
  !['off', 'false', '0', 'no'].includes(
    (process.env.CHAT_CARDS || 'on').toLowerCase(),
  );

// The model picks a layout per block. One flat shape keeps the grammar small enough for a 1.5B model:
//   facts/steps -> items [{label,value}] | table (also used for comparisons) -> columns + rows | callout -> text
const CARDS_SCHEMA = {
  type: 'object',
  properties: {
    blocks: {
      type: 'array',
      maxItems: 2,
      items: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['facts', 'steps', 'table', 'callout', 'compare'],
          },
          title: { type: 'string' },
          items: {
            type: 'array',
            maxItems: 10,
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                value: { type: 'string' },
              },
              required: ['label', 'value'],
            },
          },
          columns: { type: 'array', maxItems: 4, items: { type: 'string' } },
          rows: {
            type: 'array',
            maxItems: 8,
            items: { type: 'array', maxItems: 4, items: { type: 'string' } },
          },
          text: { type: 'string' },
          entities: {
            type: 'array',
            maxItems: 3,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                items: {
                  type: 'array',
                  maxItems: 6,
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string' },
                      value: { type: 'string' },
                    },
                    required: ['label', 'value'],
                  },
                },
              },
              required: ['name', 'items'],
            },
          },
        },
        required: ['type', 'title'],
      },
    },
    follow_ups: { type: 'array', maxItems: 3, items: { type: 'string' } },
  },
  required: ['blocks', 'follow_ups'],
};

const CARDS_PROMPT = `You turn document excerpts into small UI blocks for the question. Use ONLY information from the excerpts.
Pick the layout that fits the question:
- "steps": the question asks how to do something, a procedure, a process or "step by step". items = ordered steps; label = short step name, value = the detail.
- "compare": comparing two or more things (documents, contracts, options). entities = one per thing; name = the thing's name; items = its label/value attributes. Use the SAME labels for every entity so they line up.
- "table": several items that share the same attributes. columns = headers; rows = one array of strings per row.
- "callout": one important warning, deadline, penalty or condition. text = one or two sentences.
- "facts": otherwise, for single values. items = label/value pairs.
Return at most 2 blocks, each with a short title. Also return up to 3 short follow-up questions the excerpts could answer. If nothing fits, return empty arrays.`;

export type Block = {
  type: 'facts' | 'steps' | 'table' | 'callout' | 'compare';
  title: string;
  items?: { label: string; value: string }[];
  columns?: string[];
  rows?: string[][];
  text?: string;
  entities?: { name: string; items: { label: string; value: string }[] }[];
};

interface Cards {
  blocks: Block[];
  follow_ups: string[];
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const strs = (v: unknown) =>
  Array.isArray(v) ? v.map(str).filter(Boolean) : [];

// Never trust model output shape: keep only blocks that have what their layout needs.
function cleanBlock(raw: any): Block | null {
  const title = str(raw?.title);
  const items = (Array.isArray(raw?.items) ? raw.items : [])
    .map((i: any) => ({ label: str(i?.label), value: str(i?.value) }))
    .filter((i: { label: string; value: string }) => i.value);
  switch (raw?.type) {
    case 'facts':
    case 'steps':
      return items.length ? { type: raw.type, title, items } : null;
    case 'table': {
      const columns = strs(raw.columns).slice(0, 4);
      const rows = (Array.isArray(raw.rows) ? raw.rows : [])
        .map((r: unknown) =>
          Array.isArray(r) ? r.map((c) => str(c)).slice(0, 4) : [],
        )
        .filter((r: string[]) => r.some(Boolean));
      return rows.length ? { type: 'table', title, columns, rows } : null;
    }
    case 'compare': {
      const entities = (Array.isArray(raw.entities) ? raw.entities : [])
        .map((e: any) => ({
          name: str(e?.name),
          items: (Array.isArray(e?.items) ? e.items : [])
            .map((i: any) => ({ label: str(i?.label), value: str(i?.value) }))
            .filter((i: { label: string; value: string }) => i.value),
        }))
        .filter(
          (e: { name: string; items: unknown[] }) => e.name && e.items.length,
        );
      return entities.length >= 2
        ? { type: 'compare', title, entities: entities.slice(0, 3) }
        : null;
    }
    case 'callout': {
      const text = str(raw.text);
      return text ? { type: 'callout', title, text } : null;
    }
    default:
      return null;
  }
}

// A 1.5B model often picks the wrong layout, so force it when the wording is unambiguous.
function layoutHint(question: string): 'compare' | 'steps' | null {
  if (
    /\b(compare|comparison|versus|vs\.?|differences?|differ|difference between)\b/i.test(
      question,
    )
  )
    return 'compare';
  if (
    /\b(step[- ]by[- ]step|steps|how (do|can|should|to)|procedure|process)\b/i.test(
      question,
    )
  )
    return 'steps';
  return null;
}

// Second, schema-constrained model call (llama.cpp grammar), so even a small model returns
// valid JSON. Best-effort: any failure just means no cards, never an error to the user.
async function extractCards(
  question: string,
  context: string,
  answer: string,
): Promise<Cards | null> {
  try {
    const { baseURL, apiKey, model } = chatServer();
    const hint = layoutHint(question);
    // With a hint: exactly one block, of that type. Otherwise the model chooses.
    const schema = hint
      ? {
          ...CARDS_SCHEMA,
          properties: {
            ...CARDS_SCHEMA.properties,
            blocks: {
              ...CARDS_SCHEMA.properties.blocks,
              minItems: 1,
              maxItems: 1,
              items: {
                ...CARDS_SCHEMA.properties.blocks.items,
                properties: {
                  ...CARDS_SCHEMA.properties.blocks.items.properties,
                  type: { type: 'string', enum: [hint] },
                },
              },
            },
          },
        }
      : CARDS_SCHEMA;
    const r = await chatFetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(60000),
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 600,
        messages: [
          { role: 'system', content: CARDS_PROMPT },
          {
            role: 'user',
            content: `Excerpts:\n${context}\n\nQuestion: ${question}\nAnswer given: ${answer}`,
          },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'cards', strict: true, schema },
        },
      }),
    });
    if (!r.ok) return null;
    const parsed = JSON.parse(
      (await r.json()).choices?.[0]?.message?.content ?? '',
    );
    const blocks = (Array.isArray(parsed.blocks) ? parsed.blocks : [])
      .map(cleanBlock)
      .filter((b: Block | null): b is Block => b !== null)
      .slice(0, 2);
    const follow_ups = strs(parsed.follow_ups).slice(0, 3);
    return blocks.length || follow_ups.length ? { blocks, follow_ups } : null;
  } catch (err) {
    console.error('cards extraction failed', (err as Error).message);
    return null;
  }
}

app.post('/chat', async (req, res) => {
  try {
    const {
      query,
      case: caseId,
      document: documentId,
    } = req.body as {
      query?: string;
      case?: string;
      document?: string;
    };

    if (!query || !query.trim()) {
      return res.status(400).json({ error: 'query is required' });
    }
    // Skip the graph's "retrieve vs. answer directly" routing LLM call: this
    // endpoint is always a document-grounded chat, so always retrieve. That
    // cuts one full model round-trip off every request, which matters a lot
    // on slow local inference.
    // Headers go out now so the UI can show progress; later errors are sent as an {error} line.
    res.setHeader('Content-Type', 'application/x-ndjson');
    const step = (status: string) =>
      res.write(JSON.stringify({ status }) + '\n');
    step('Searching documents…');
    const t0 = Date.now();
    const configuration = baseConfigurable(caseId, documentId);
    const retriever = await makeRetriever({ configurable: configuration });
    const documents = await retriever.invoke(query);
    const tRetrieve = Date.now() - t0;

    const model = await loadChatModel('local/qwen2.5-1.5b-instruct');
    const context = formatDocs(documents);
    const formattedPrompt = await RESPONSE_SYSTEM_PROMPT.invoke({
      question: query,
      context,
    });
    if (documents.length === 0) {
      res.write(JSON.stringify({ sources: [] }) + '\n');
      res.write(
        JSON.stringify({
          token:
            'No matching indexed documents found. Add a file or link first.',
        }) + '\n',
      );
      return res.end();
    }
    step('Writing answer…');
    res.write(
      JSON.stringify({
        sources: documents.map((d) => ({
          content: d.pageContent.slice(0, 300),
          metadata: d.metadata,
        })),
        cards: cardsOn(), // tells the UI whether to render rich cards or the plain layout
      }) + '\n',
    );
    let first = true;
    let answer = '';
    let failed = false;
    try {
      for await (const chunk of await model.stream(
        formattedPrompt.toChatMessages(),
      )) {
        if (first) {
          console.log(
            `chat timing: retrieve=${tRetrieve}ms first-token=${Date.now() - t0 - tRetrieve}ms`,
          );
          first = false;
        }
        const token = typeof chunk.content === 'string' ? chunk.content : '';
        if (token) {
          answer += token;
          res.write(JSON.stringify({ token }) + '\n');
        }
      }
    } catch (err) {
      console.error('chat stream error', err);
      res.write(JSON.stringify({ error: (err as Error).message }) + '\n');
      failed = true;
    }
    if (cardsOn() && !failed && answer.trim()) {
      step('Building cards…');
      const t1 = Date.now();
      const cards = await extractCards(query, context, answer);
      console.log(
        `cards extraction: ${Date.now() - t1}ms ${cards ? 'ok' : 'none'}`,
      );
      if (cards) res.write(JSON.stringify({ cards }) + '\n');
    }
    res.end();
  } catch (err) {
    console.error('chat error', err);
    if (res.headersSent) {
      res.write(JSON.stringify({ error: (err as Error).message }) + '\n');
      return res.end();
    }
    res.status(500).json({ error: (err as Error).message });
  }
});

app.listen(PORT, () => {
  console.log(`Daksha app-server listening on http://localhost:${PORT}`);
});
