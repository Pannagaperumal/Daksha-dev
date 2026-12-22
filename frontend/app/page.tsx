"use client";

import { useEffect, useRef, useState, FormEvent } from "react";
import { api, DocumentItem, Paginated } from "@/lib/api";
import { friendlyError } from "@/lib/errors";
import { ask, Block, Cards, ChatSource, ragHealth } from "@/lib/rag";

interface Turn {
  role: "user" | "assistant";
  content: string;
  sources?: ChatSource[];
  error?: boolean;
  steps?: string[]; // progress steps announced by the server, in order
  rich?: boolean; // server CHAT_CARDS=on: render cards instead of the plain layout
  cards?: Cards;
}

type Step = { label: string; up: boolean | null; ms?: number };

// Footer flow: one node per pipeline step, in the order a question travels. Labels are
// deliberately generic. up === null means "unknown" (an earlier step is down).
function HealthFooter() {
  const [steps, setSteps] = useState<Step[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    async function check() {
      const t = Date.now();
      const [backend, rag] = await Promise.all([
        api.get("/documents/documents/").then(() => true, () => false),
        ragHealth(),
      ]);
      const unknown = !rag.rag.up;
      const dep = (s?: { up: boolean; ms: number }): Pick<Step, "up" | "ms"> =>
        unknown || !s ? { up: null } : s;
      setSteps([
        { label: "Documents API", up: backend, ms: Date.now() - t },
        { label: "RAG server", ...rag.rag },
        { label: "Embeddings", ...dep(rag.embeddings) },
        { label: "Vector search", ...dep(rag.chroma) },
        { label: "Answer generation", ...dep(rag.chat) },
        ...(rag.vision ? [{ label: "Image reading", ...rag.vision }] : []),
      ]);
    }
    check();
    const id = setInterval(check, 10000);
    return () => clearInterval(id);
  }, []);

  const down = steps.filter((s) => s.up === false).length;
  const unknown = steps.filter((s) => s.up === null).length;
  const dot = (up: boolean | null) => (up === null ? "bg-neutral-300" : up ? "bg-green-500" : "bg-red-500");

  return (
    <footer className="border-t border-neutral-200 bg-white">
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="mx-auto flex w-full max-w-6xl items-center gap-2 px-4 py-2 text-xs text-neutral-600"
      >
        <span className={`h-2 w-2 rounded-full ${steps.length === 0 ? "bg-neutral-300" : down ? "bg-red-500" : unknown ? "bg-neutral-300" : "bg-green-500"}`} />
        <span className="font-semibold uppercase tracking-wide text-neutral-400">System health</span>
        <span>
          {steps.length === 0 ? "checking…" : down ? `${down} down` : unknown ? "partly unknown" : "all running"}
        </span>
        <span className="ml-auto text-neutral-400">{open ? "▾ Hide" : "▸ Show"}</span>
      </button>
      {open && (
        <ol className="mx-auto flex w-full max-w-6xl flex-col items-stretch gap-1 px-4 pb-3 md:flex-row md:items-center">
          {steps.map((s, i) => (
            <li key={s.label} className="flex flex-1 flex-col items-stretch md:flex-row md:items-center">
              <div
                className={`flex-1 rounded-md border px-3 py-2 text-xs ${
                  s.up === false ? "border-red-200 bg-red-50" : "border-neutral-200 bg-neutral-50"
                }`}
              >
                <div className="flex items-center gap-1.5 font-medium text-neutral-700">
                  <span className={`h-2 w-2 rounded-full ${dot(s.up)}`} />
                  {s.label}
                </div>
                <div className="mt-0.5 text-neutral-500">
                  {s.up === null ? "unknown" : s.up ? "running" : "down"}
                  {s.up !== null && s.ms !== undefined && ` · ${s.ms} ms`}
                </div>
              </div>
              {i < steps.length - 1 && (
                <span aria-hidden className="px-1.5 text-center text-neutral-300">
                  <span className="md:hidden">↓</span>
                  <span className="hidden md:inline">→</span>
                </span>
              )}
            </li>
          ))}
        </ol>
      )}
    </footer>
  );
}

// Progress tracker: finished steps get a tick, the current one pulses.
function Steps({ steps }: { steps: string[] }) {
  return (
    <ol className="flex flex-col gap-1 rounded-lg bg-neutral-100 px-3 py-2 text-xs text-neutral-500">
      {steps.map((st, i) => {
        const current = i === steps.length - 1;
        return (
          <li key={i} className={`flex items-center gap-2 ${current ? "text-neutral-700" : ""}`}>
            {current ? (
              <span className="h-2 w-2 animate-pulse rounded-full bg-indigo-500" />
            ) : (
              <span className="text-green-600">✓</span>
            )}
            {st}
          </li>
        );
      })}
    </ol>
  );
}

const isImage = (d: DocumentItem) => [".png", ".jpg", ".jpeg", ".webp"].includes(d.file_extension);
const icon = (d?: DocumentItem) => (d?.source_url ? "🔗" : d && isImage(d) ? "🖼️" : "📄");

function SourceCards({ sources, docs }: { sources: ChatSource[]; docs: DocumentItem[] }) {
  // One chip per document, even when several of its chunks matched.
  const seen = new Map<string, { title: string; doc?: DocumentItem }>();
  for (const s of sources) {
    const key = s.metadata.document ?? s.metadata.title ?? "";
    if (!seen.has(key))
      seen.set(key, {
        title: s.metadata.title ?? "Document",
        doc: docs.find((d) => String(d.id) === s.metadata.document),
      });
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      <span className="text-neutral-400">Sources:</span>
      {[...seen.values()].map((d, i) =>
        d.doc ? (
          <a
            key={i}
            href={d.doc.source_url || d.doc.file}
            target="_blank"
            rel="noreferrer"
            title="Open source"
            className="rounded-2xl border border-neutral-200 bg-white px-2.5 py-0.5 text-neutral-700 hover:bg-neutral-50"
          >
            {isImage(d.doc) && (
              // eslint-disable-next-line @next/next/no-img-element -- local file served by Django
              <img src={d.doc.file} alt="" className="my-1 max-h-40 rounded" />
            )}
            {icon(d.doc)} {d.title}
          </a>
        ) : (
          <span key={i} className="rounded-full border border-neutral-200 bg-white px-2.5 py-0.5 text-neutral-700">
            📄 {d.title}
          </span>
        )
      )}
    </div>
  );
}

function BlockView({ block }: { block: Block }) {
  const box = "rounded-md border border-neutral-200 bg-white p-3 text-xs";
  const heading = (fallback: string) => (
    <p className="mb-1.5 font-medium text-neutral-400">{block.title || fallback}</p>
  );

  // Side-by-side: one card per thing compared, same labels in each so rows line up.
  if (block.type === "compare" && block.entities)
    return (
      <div className="min-w-[min(100%,34rem)]">
        {block.title && <p className="mb-1.5 text-xs font-medium text-neutral-400">{block.title}</p>}
        <div
          className="grid gap-2"
          style={{ gridTemplateColumns: `repeat(${block.entities.length}, minmax(0, 1fr))` }}
        >
          {block.entities.map((e, i) => (
            <div key={i} className="overflow-hidden rounded-md border border-neutral-200 bg-white text-xs">
              <div className="border-b border-indigo-100 bg-indigo-50 px-3 py-2 font-semibold text-indigo-800">
                {e.name}
              </div>
              <dl className="flex flex-col gap-2 p-3">
                {e.items.map((it, ii) => (
                  <div key={ii}>
                    <dt className="text-neutral-400">{it.label}</dt>
                    <dd className="font-medium text-neutral-800">{it.value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      </div>
    );

  if (block.type === "steps")
    return (
      <div className={box}>
        {heading("Steps")}
        <ol className="flex flex-col gap-2">
          {block.items?.map((it, i) => (
            <li key={i} className="flex gap-2.5">
              <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full bg-indigo-600 text-[10px] font-semibold text-white">
                {i + 1}
              </span>
              <div className="min-w-0">
                {it.label && <div className="font-medium text-neutral-800">{it.label}</div>}
                <div className="text-neutral-600">{it.value}</div>
              </div>
            </li>
          ))}
        </ol>
      </div>
    );

  if (block.type === "table")
    return (
      <div className={`${box} overflow-x-auto`}>
        {heading("Table")}
        <table className="w-full border-collapse text-left">
          {block.columns && block.columns.length > 0 && (
            <thead>
              <tr>
                {block.columns.map((c, i) => (
                  <th key={i} className="border-b border-neutral-200 px-2 py-1 font-medium text-neutral-500">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
          )}
          <tbody>
            {block.rows?.map((r, ri) => (
              <tr key={ri} className="border-b border-neutral-100 last:border-0">
                {r.map((c, ci) => (
                  <td key={ci} className={`px-2 py-1 ${ci === 0 ? "font-medium text-neutral-800" : "text-neutral-600"}`}>
                    {c}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );

  if (block.type === "callout")
    return (
      <div className="flex gap-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
        <span aria-hidden>⚠️</span>
        <div>
          {block.title && <div className="font-semibold">{block.title}</div>}
          <div>{block.text}</div>
        </div>
      </div>
    );

  return (
    <div className={box}>
      {heading("Key facts")}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {block.items?.map((f, i) => (
          <div key={i} className="contents">
            <dt className="text-neutral-500">{f.label}</dt>
            <dd className="font-medium text-neutral-800">{f.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export default function Home() {
  const [docs, setDocs] = useState<DocumentItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [link, setLink] = useState("");
  const [retrying, setRetrying] = useState<number | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [scope, setScope] = useState(""); // "" = all documents
  const [turns, setTurns] = useState<Turn[]>([]);
  const [query, setQuery] = useState("");
  const [asking, setAsking] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  // shortcut: first page only (20 docs, DRF default), add paging if you need more.
  const load = () =>
    api
      .get<Paginated<DocumentItem>>("/documents/documents/")
      .then((r) => setDocs(r.results))
      .catch(() => setUploadError("Can't load your documents — the backend isn't running. Check System health."));

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [turns, asking]);

  async function add(name: string, form: FormData): Promise<boolean> {
    setUploading(true);
    setUploadError(null);
    try {
      const doc = await api.post<DocumentItem>("/documents/documents/", form);
      if (!doc.is_indexed)
        setUploadError(`"${name}" was added but couldn't be indexed. ${friendlyError(doc.ingest_error)}`);
      await load();
      return true;
    } catch (err) {
      setUploadError(`Couldn't add "${name}". ${friendlyError(err instanceof Error ? err.message : "")}`);
      return false;
    } finally {
      setUploading(false);
    }
  }

  function onUpload(file: File | undefined) {
    if (!file) return;
    const form = new FormData();
    form.append("title", file.name);
    form.append("file", file);
    add(file.name, form);
  }

  async function onAddLink(e: FormEvent) {
    e.preventDefault();
    const url = link.trim();
    const form = new FormData();
    form.append("source_url", url);
    if (await add(url, form)) setLink("");
  }

  async function retry(d: DocumentItem) {
    setRetrying(d.id);
    setUploadError(null);
    try {
      const r = await api.post<DocumentItem>(`/documents/documents/${d.id}/reindex/`);
      if (!r.is_indexed) setUploadError(`"${d.title}" still couldn't be indexed. ${friendlyError(r.ingest_error)}`);
    } catch {
      setUploadError(`"${d.title}" couldn't be retried. ${friendlyError("not reachable")}`);
    }
    setRetrying(null);
    load();
  }

  async function remove(d: DocumentItem) {
    if (!confirm(`Remove "${d.title}"? Its content will no longer be searchable.`)) return;
    try {
      await api.del(`/documents/documents/${d.id}/`);
      if (scope === String(d.id)) setScope("");
      setUploadError(null);
    } catch {
      setUploadError(`Couldn't remove "${d.title}". The document service must be running — check System health.`);
    }
    load();
  }

  function onAsk(e: FormEvent) {
    e.preventDefault();
    submit(query);
  }

  async function submit(text: string) {
    const q = text.trim();
    if (!q || asking) return;
    setQuery("");
    // Add user turn + an empty assistant turn that tokens stream into.
    setTurns((t) => [...t, { role: "user", content: q }, { role: "assistant", content: "", steps: ["Sending…"] }]);
    setAsking(true);
    const patchLast = (f: (t: Turn) => Turn) =>
      setTurns((ts) => [...ts.slice(0, -1), f(ts[ts.length - 1])]);
    try {
      await ask(q, scope || undefined, {
        status: (step) => patchLast((t) => ({ ...t, steps: [...(t.steps ?? []), step] })),
        sources: (sources, rich) => patchLast((t) => ({ ...t, sources, rich })),
        cards: (cards) => patchLast((t) => ({ ...t, cards })),
        token: (tok) => patchLast((t) => ({ ...t, content: t.content + tok })),
      });
    } catch (err) {
      patchLast((t) => ({
        ...t,
        content: friendlyError(err instanceof Error ? err.message : ""),
        error: true,
      }));
    } finally {
      setAsking(false);
    }
  }

  const indexed = docs.filter((d) => d.is_indexed);

  return (
    <div className="flex h-full w-full flex-col">
    <div className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col gap-4 p-4 md:flex-row">
      <aside className="flex flex-col rounded-lg border border-neutral-200 bg-white md:w-80 md:flex-shrink-0">
        <h1 className="border-b border-neutral-200 px-4 py-3 text-base font-semibold">Daksha</h1>
        <label className="m-3 flex cursor-pointer flex-col items-center rounded-md border border-dashed border-neutral-300 px-3 py-5 text-sm text-neutral-500 hover:bg-neutral-50">
          {uploading ? "Adding & indexing…" : "Click to upload a PDF, image or text file"}
          <input
            type="file"
            accept=".pdf,.png,.jpg,.jpeg,.webp,.txt,.md"
            className="hidden"
            disabled={uploading}
            onChange={(e) => {
              onUpload(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </label>
        <form onSubmit={onAddLink} className="mx-3 mb-3 flex gap-2">
          <input
            type="url"
            required
            aria-label="Web link"
            placeholder="…or paste a link"
            value={link}
            onChange={(e) => setLink(e.target.value)}
            disabled={uploading}
            className="min-w-0 flex-1 rounded-md border border-neutral-300 px-3 py-1.5 text-sm focus:border-indigo-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={uploading || !link.trim()}
            className="rounded-md border border-neutral-300 px-3 py-1.5 text-sm text-neutral-700 hover:bg-neutral-50 disabled:opacity-50"
          >
            Add
          </button>
        </form>
        {uploadError && (
          <div className="mx-3 mb-2 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            <span className="flex-1">{uploadError}</span>
            <button onClick={() => setUploadError(null)} aria-label="Dismiss" className="text-red-400 hover:text-red-700">
              ✕
            </button>
          </div>
        )}
        <ul className="min-h-0 flex-1 divide-y divide-neutral-100 overflow-y-auto">
          {docs.length === 0 && <li className="px-4 py-3 text-sm text-neutral-400">No documents yet.</li>}
          {docs.map((d) => (
            <li key={d.id} className="flex items-center justify-between gap-2 px-4 py-2.5">
              <div className="min-w-0">
                <a
                  href={d.source_url || d.file}
                  target="_blank"
                  rel="noreferrer"
                  className="block truncate text-sm hover:underline"
                >
                  {icon(d)} {d.title}
                </a>
                <span className={`text-xs ${d.is_indexed ? "text-green-600" : "text-red-600"}`}>
                  {d.is_indexed ? "Ready" : "Not indexed"}
                </span>
              </div>
              <div className="flex flex-shrink-0 items-center gap-2 text-xs">
                {!d.is_indexed && (
                  <button
                    onClick={() => retry(d)}
                    disabled={retrying !== null}
                    className="text-neutral-500 underline disabled:opacity-50"
                  >
                    {retrying === d.id ? "Retrying…" : "Retry"}
                  </button>
                )}
                <button onClick={() => remove(d)} className="text-red-500 hover:text-red-700" title="Remove">
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      </aside>

      <section className="flex min-h-0 flex-1 flex-col rounded-lg border border-neutral-200 bg-white">
        <div className="flex items-center justify-between gap-2 border-b border-neutral-200 px-4 py-3">
          <h2 className="text-sm font-semibold text-neutral-700">Ask your documents</h2>
          <select
            value={scope}
            onChange={(e) => setScope(e.target.value)}
            className="max-w-[50%] truncate rounded-md border border-neutral-300 px-2 py-1 text-sm"
          >
            <option value="">All documents</option>
            {indexed.map((d) => (
              <option key={d.id} value={d.id}>
                {d.title}
              </option>
            ))}
          </select>
        </div>

        <div className="flex min-h-64 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
          {turns.length === 0 && (
            <p className="text-sm text-neutral-400">
              Add a PDF, image, text file or web link, then ask a question. Runs on a local model, so replies can take a while.
            </p>
          )}
          {turns.map((t, i) => {
            const live = asking && i === turns.length - 1;
            return (
              <div
                key={i}
                className={`flex max-w-[90%] flex-col gap-2 ${t.role === "user" ? "self-end" : "self-start"}`}
              >
                {t.content && (
                  <div
                    className={`rounded-lg px-3 py-2 text-sm ${
                      t.role === "user"
                        ? "bg-indigo-600 text-white"
                        : t.error
                        ? "bg-red-50 text-red-700"
                        : "bg-neutral-100 text-neutral-800"
                    }`}
                  >
                    <p className="whitespace-pre-wrap">{t.content}</p>
                    {/* plain layout (CHAT_CARDS=off): collapsed sources inside the bubble */}
                    {!t.rich && t.sources && t.sources.length > 0 && (
                      <details className="mt-2 text-xs opacity-80">
                        <summary className="cursor-pointer">{t.sources.length} sources</summary>
                        {t.sources.map((s, si) => (
                          <p key={si} className="mt-1 rounded bg-white/60 p-1.5">
                            {s.metadata.title && <b>{s.metadata.title}: </b>}
                            {s.content}…
                          </p>
                        ))}
                      </details>
                    )}
                  </div>
                )}
                {live && t.steps && <Steps steps={t.steps} />}
                {t.rich && t.sources && t.sources.length > 0 && <SourceCards sources={t.sources} docs={docs} />}
                {t.cards?.blocks.map((b, bi) => <BlockView key={bi} block={b} />)}
                {t.cards && t.cards.follow_ups.length > 0 && !asking && (
                  <div className="flex flex-wrap gap-1.5">
                    {t.cards.follow_ups.map((f, fi) => (
                      <button
                        key={fi}
                        onClick={() => submit(f)}
                        className="rounded-full border border-indigo-200 bg-indigo-50 px-3 py-1 text-xs text-indigo-700 hover:bg-indigo-100"
                      >
                        {f}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          <div ref={bottomRef} />
        </div>

        <form onSubmit={onAsk} className="flex gap-2 border-t border-neutral-200 p-3">
          <input
            className="flex-1 rounded-md border border-neutral-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
            placeholder="Ask a question…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            disabled={asking}
          />
          <button
            type="submit"
            disabled={asking || !query.trim()}
            className="rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            Ask
          </button>
        </form>
      </section>
    </div>
    <HealthFooter />
    </div>
  );
}
