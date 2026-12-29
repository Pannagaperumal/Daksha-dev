# Daksha

**Ask questions about your legal documents, and get answers with sources, entirely on your own computer.**

[![Daksha launch video: unplug the internet, and it still answers](docs/launch.gif)](docs/launch.mp4)

*Preview without sound. Click it for the full video with sound. The screen is a redraw, and reading an image really takes 10 to 30 seconds.*

## About

Daksha is a document assistant for legal work. You add the material you have (PDFs, photos and scans of papers, web pages, notes), then ask questions in plain language. Daksha finds the passages that matter, answers from those passages only, and shows which documents it used.

- **Private by design.** The AI models run locally with [llama.cpp](https://github.com/ggml-org/llama.cpp). Documents and questions are not sent to a cloud AI service, unless you turn on the optional [gateway](#gateway). The only outside request the app makes for your content is downloading a web link you add.
- **More than PDFs.** Images are read by a local vision model, and web pages are saved as text, so both can be searched like any other document.
- **Answers you can check.** Every answer lists its sources, with a preview for images and a link to the original.
- **Runs on modest hardware.** It is developed on a laptop with a 4 GB GPU, and also runs without one, more slowly. See [PERFORMANCE.md](PERFORMANCE.md).

**Status:** a single-user local app. There is no login, so don't expose it to a network. The backend also has API models for lawyers and cases, but the current screen only covers documents and chat.

**Built with:** Next.js, Django REST Framework, Node.js, LangChain / LangGraph, Chroma and llama.cpp.

## Contents

- [What you can add](#what-you-can-add)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Images](#images)
- [Settings](#settings)
- [Gateway](#gateway)
- [API](#api)
- [Project layout](#project-layout)
- [Tests](#tests)
- [Troubleshooting](#troubleshooting)

## What you can add

| Source | Formats | How it becomes searchable |
|---|---|---|
| Documents | `.pdf` | Text is taken from the PDF |
| Images | `.png`, `.jpg`, `.jpeg`, `.webp` | A local vision model copies the text and describes the picture |
| Text | `.txt`, `.md` | Used as is |
| Web links | Web pages, or a link straight to any type above | Downloaded once; pages are saved as text |

The limit is 10 MB per file or link. Not supported yet: audio, video, Word files, pictures inside PDFs, and scanned PDFs (upload the pages as images instead).

## How it works

### Services

```mermaid
flowchart LR
    U([You]) --> FE["Frontend<br/>Next.js :3000"]
    FE -->|"add, list, remove"| DJ["Documents API<br/>Django :8000"]
    FE -->|"ask, health"| RAG["RAG server<br/>Node.js :2100"]
    DJ -->|"file to index"| RAG
    DJ --> DB[("SQLite and<br/>media files")]
    DJ -.->|"download a link"| WEB(["Public web"])
    RAG --> CH[("Chroma :8200<br/>search index")]
    subgraph models ["Local AI models (llama.cpp)"]
        CHAT["Chat :8081<br/>Qwen2.5 1.5B"]
        EMB["Embeddings :8082<br/>EmbeddingGemma 300M"]
        VIS["Vision :8083, optional<br/>Qwen3-VL 2B"]
    end
    RAG --> CHAT
    RAG -.->|"optional"| GW["Gateway, such as Setu"]
    RAG --> EMB
    RAG --> VIS
```

`run-all.sh` also starts a LangGraph Studio server on port 2024. It is only for debugging.

### Adding a document

```mermaid
flowchart TD
    A{"File or link?"} -->|Link| B["Check the address is public,<br/>then download it"]
    A -->|File| D
    B -->|"Web page"| C["Keep the readable text"]
    B -->|"PDF, image or text"| D["Save the file"]
    C --> D
    D --> E{"File type"}
    E -->|PDF| F["Extract text"]
    E -->|Image| G["Vision model writes out<br/>the text and a description"]
    E -->|Text| H["Read as is"]
    F --> I["Split into passages<br/>of about 500 characters"]
    G --> I
    H --> I
    I --> J["Turn each passage<br/>into a vector"]
    J --> K[("Store in Chroma")]
    K --> L(["Ready to ask"])
```

If indexing fails, the document is still saved and marked **Not indexed**, with a **Retry** button.

### Asking a question

```mermaid
sequenceDiagram
    actor You
    participant FE as Frontend
    participant RAG as RAG server
    participant EMB as Embeddings
    participant CH as Chroma
    participant LLM as Chat model
    You->>FE: Ask a question
    FE->>RAG: POST /chat
    RAG->>EMB: Turn the question into a vector
    RAG->>CH: Find the closest passages
    CH-->>RAG: Top 2 (RETRIEVAL_K)
    RAG-->>FE: Sources
    RAG->>LLM: Question and passages
    LLM-->>FE: Answer, word by word (through the RAG server)
    opt CHAT_CARDS=on
        RAG->>LLM: Pick a layout and fill it in
        RAG-->>FE: Cards and follow-up questions
    end
```

## Quick start

These steps are for Linux. For Windows, see [PERFORMANCE.md](PERFORMANCE.md#5-running-on-windows).

**You need**

- Python 3.12 or newer, Node.js 20 or newer, and Docker (for Chroma)
- [llama.cpp](https://github.com/ggml-org/llama.cpp), built so that `~/llama.cpp/build/bin/llama-server` exists
- A chat model at `~/models/qwen2.5-1.5b-instruct-q4_k_m.gguf`
- An embedding model: `embeddinggemma-300M-qat-q4_0` from `ggml-org`, in the Hugging Face cache
- Optional: the vision model, see [Images](#images)

If your files are somewhere else, set their paths in `.env`.

**Run it**

```bash
cp .env.example .env    # optional: every value has a default
./run-all.sh
```

The script installs dependencies, updates the database and starts everything. Open <http://localhost:3000>. Ctrl+C stops everything except the Chroma container.

> The search index lives inside the `daksha-chroma` container. Removing that container deletes the index.

## Images

Reading images needs an extra model (about 1.6 GB to download). Without it everything else works, and images are saved but marked **Not indexed**.

```bash
cd ~/models
base=https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/main
curl -fLO "$base/Qwen3VL-2B-Instruct-Q4_K_M.gguf"
curl -fLO "$base/mmproj-Qwen3VL-2B-Instruct-Q8_0.gguf"
```

Restart `./run-all.sh`, then press **Retry** on any image that was not indexed. WebP images also need `ffmpeg` installed.

An image takes roughly 10 to 30 seconds with a GPU, and a minute or more without. Small or blurry text can be misread, so check the original for anything important.

## Settings

All settings are in `.env` at the project root, and [`.env.example`](.env.example) explains each one. The most useful:

| Setting | Meaning | Default |
|---|---|---|
| `CHAT_CARDS` | Show cards and follow-up questions (one more model call per answer) | `on` |
| `RETRIEVAL_K` | Passages used per answer | `2` |
| `CHAT_MAX_TOKENS` | Longest answer | `200` |
| `GPU_LAYERS` | Chat and embedding layers on the GPU (`0` = CPU) | `99` |
| `VISION_GPU_LAYERS` | Vision layers on the GPU. Use `99` only with 6 GB or more | `0` |

### Gateway

Off by default. Daksha is complete without it.

Turn it on to send chat through a gateway with an OpenAI-compatible API, such as [Setu](https://github.com/Pannagaperumal/setu). It can switch to another model when one fails, and it keeps track of usage and a budget. Set these in `.env` and restart:

| Setting | Meaning |
|---|---|
| `GATEWAY_URL` | For example `http://localhost:8080/v1`. Leave it empty to use the local model |
| `GATEWAY_API_KEY` | The key that the gateway gave you |
| `GATEWAY_MODEL` | A model name from the gateway's list (default `local`) |

- **Privacy:** questions and the matching passages go to the model that the gateway uses. If that is a cloud model, they leave your computer. Images and search always stay local.
- **Failures:** if the gateway is down or refuses, Daksha says so. It never switches to another model on its own.
- **Tracing:** the RAG server logs the gateway's request ID for each answer.

## API

**Documents API** (Django, port 8000). Full reference at <http://localhost:8000/swagger/>.

| Request | Purpose |
|---|---|
| `GET /api/documents/documents/` | List documents |
| `POST /api/documents/documents/` | Add one: send either `file` or `source_url`; `title` is optional |
| `POST /api/documents/documents/{id}/reindex/` | Try indexing again |
| `DELETE /api/documents/documents/{id}/` | Remove the document and its index entries |

```bash
curl -F "file=@receipt.png" http://localhost:8000/api/documents/documents/
curl -F "source_url=https://example.com/" http://localhost:8000/api/documents/documents/
```

A document that was saved but could not be indexed returns `is_indexed: false` and the reason in `ingest_error`. `/api/accounts/` and `/api/cases/` exist too, but the current screen does not use them.

**RAG server** (Node.js, port 2100)

| Request | Purpose |
|---|---|
| `POST /chat` | Ask: `{"query": "...", "document": "<id, optional>"}`. Streams one JSON object per line |
| `POST /ingest` | Index a file. Used by Django |
| `DELETE /documents/{id}` | Remove a document from the index. Used by Django |
| `GET /health` | Status of the services it depends on |

## Project layout

```
backend/                 Django API
  documents/             uploads, links (links.py), calls to the RAG server
  accounts/, cases/      lawyer and case models
frontend/                Next.js app (app/page.tsx is the whole screen)
rag-backend/             Node.js RAG service
  src/app-server.ts      indexing, image reading, chat, cards
  src/shared/            vector store and model loading
  src/ingestion_graph/, src/retrieval_graph/   LangGraph graphs and prompts
scripts/e2e.py           end-to-end check of all the services
run-all.sh               starts everything
PERFORMANCE.md           speed measurements and hardware advice
```

## Tests

CI runs all of these on every pull request.

```bash
backend/.venv/bin/python backend/manage.py test accounts cases documents
npm run lint --workspace frontend && npm run build --workspace frontend
(cd rag-backend && npm run lint && npm run typecheck && npm test)

# End to end: needs Chroma running, no AI models
docker start daksha-chroma
backend/.venv/bin/python scripts/e2e.py
```

The end-to-end check starts the real Django API and RAG server against a real Chroma. It adds a text file and an image, asks questions, checks that the right source is used, then removes them and checks they are gone. Small stand-ins replace the AI models, so it tests how the services work together, not answer quality. It uses temporary data and never touches your documents.

## Troubleshooting

Open **System health** at the bottom of the page first. It shows which service is down.

| Problem | What to do |
|---|---|
| An image says "Not indexed" | Install the vision model (see [Images](#images)), restart, then press **Retry** |
| A link can't be added | It must be public. Pages that need a login or JavaScript can't be read, and private network addresses are blocked on purpose |
| A scanned PDF has no text | Upload the pages as images |
| The chat model stops at startup with "out of memory" | Keep `VISION_GPU_LAYERS=0`, or lower `GPU_LAYERS` |
| `npm install` fails in `rag-backend` with `ERESOLVE` | Use `npm install --legacy-peer-deps` |
| Startup says a model file is missing | Set `LLAMA_SERVER`, `CHAT_MODEL` or `EMBED_MODEL` in `.env` |

## License

[MIT](LICENSE)
