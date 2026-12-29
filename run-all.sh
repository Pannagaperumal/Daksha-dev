#!/usr/bin/env bash
# Start the local llama.cpp models, Chroma, the Django backend, the rag-backend app-server (+ LangGraph
# dev server for Studio) and the frontend together. Ctrl+C stops them all.
set -euo pipefail
set -m   # each background job gets its own process group, so we can kill whole trees

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Local settings: see .env.example. Exported so every service below inherits them.
# Plain KEY=VALUE lines only (no quotes). A variable already set in the shell wins over the file.
if [ -f "$ROOT/.env" ]; then
  while IFS= read -r line; do
    line="${line%%#*}"
    [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    key="${BASH_REMATCH[1]}"; val="${BASH_REMATCH[2]}"
    val="${val%"${val##*[![:space:]]}"}"   # trim trailing spaces
    [ -n "${!key+x}" ] || export "$key=$val"
  done < "$ROOT/.env"
fi

BACKEND_PORT="${BACKEND_PORT:-8000}"
RAG_PORT="${RAG_PORT:-2100}"              # app-server
CHROMA_PORT="${CHROMA_PORT:-8200}"
CHAT_PORT="${CHAT_PORT:-8081}"
CHAT_HOST="${CHAT_HOST:-127.0.0.1}"       # address the chat model listens on
EMBED_PORT="${EMBED_PORT:-8082}"
VISION_PORT="${VISION_PORT:-8083}"
LANGGRAPH_PORT="${LANGGRAPH_PORT:-2024}"  # langgraph dev server, only used by LangGraph Studio
CHROMA_CONTAINER="${CHROMA_CONTAINER:-daksha-chroma}"
GPU_LAYERS="${GPU_LAYERS:-99}"
CHAT_CONTEXT="${CHAT_CONTEXT:-4096}"
# Local models (llama.cpp). Override in .env if your paths differ.
LLAMA_SERVER="${LLAMA_SERVER:-$HOME/llama.cpp/build/bin/llama-server}"
CHAT_MODEL="${CHAT_MODEL:-$HOME/models/qwen2.5-1.5b-instruct-q4_k_m.gguf}"
EMBED_MODEL="${EMBED_MODEL:-$(ls "$HOME"/.cache/huggingface/hub/models--ggml-org--embeddinggemma-300M-qat-q4_0-GGUF/snapshots/*/*.gguf 2>/dev/null | head -1 || true)}"
# Optional: reads uploaded images. Without these two files everything else still works.
VISION_MODEL="${VISION_MODEL:-$HOME/models/Qwen3VL-2B-Instruct-Q4_K_M.gguf}"
VISION_MMPROJ="${VISION_MMPROJ:-$HOME/models/mmproj-Qwen3VL-2B-Instruct-Q8_0.gguf}"
VISION_GPU_LAYERS="${VISION_GPU_LAYERS:-0}"   # 0 fits next to the other two models on a 4 GB GPU

# Service URLs follow the ports above unless set explicitly in .env.
export APP_SERVER_PORT="$RAG_PORT"
export LOCAL_CHAT_URL="${LOCAL_CHAT_URL:-http://$CHAT_HOST:$CHAT_PORT/v1}"
export LOCAL_EMBEDDINGS_URL="${LOCAL_EMBEDDINGS_URL:-http://localhost:$EMBED_PORT/v1}"
export CHROMA_URL="${CHROMA_URL:-http://localhost:$CHROMA_PORT}"
export RAG_APP_SERVER_URL="${RAG_APP_SERVER_URL:-http://localhost:$RAG_PORT}"   # used by Django
export NEXT_PUBLIC_RAG_URL="${NEXT_PUBLIC_RAG_URL:-http://localhost:$RAG_PORT}"
export NEXT_PUBLIC_API_URL="${NEXT_PUBLIC_API_URL:-http://localhost:$BACKEND_PORT/api}"

pids=()
cleanup() {
  echo -e "\nStopping services..."
  for pid in "${pids[@]}"; do
    kill -TERM -- -"$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT
trap "exit 130" INT TERM

# Prefix each line of a service's output with its name.
start() {
  local name="$1" dir="$2"; shift 2
  (cd "$dir" && "$@" 2>&1 | sed -u "s/^/[$name] /") &
  pids+=("$!")
}

# --- Django backend setup ---
if [ ! -x "$ROOT/backend/.venv/bin/python" ]; then
  echo "[backend] creating virtualenv..."
  python3 -m venv "$ROOT/backend/.venv"
fi
"$ROOT/backend/.venv/bin/pip" install -q -r "$ROOT/backend/requirements.txt"
"$ROOT/backend/.venv/bin/python" "$ROOT/backend/manage.py" migrate --noinput

# --- Node dependencies ---
[ -d "$ROOT/rag-backend/node_modules" ] || (cd "$ROOT/rag-backend" && npm install --legacy-peer-deps)
[ -d "$ROOT/node_modules" ]             || (cd "$ROOT" && npm install)   # frontend workspace

# LangGraph Studio stops if this file is missing. Its values are the local defaults.
[ -f "$ROOT/rag-backend/.env" ] || cp "$ROOT/rag-backend/.env.example" "$ROOT/rag-backend/.env"

# --- Chroma vector store (localhost:$CHROMA_PORT) ---
if docker inspect "$CHROMA_CONTAINER" >/dev/null 2>&1; then
  docker start "$CHROMA_CONTAINER" >/dev/null
else
  docker run -d --name "$CHROMA_CONTAINER" -p "$CHROMA_PORT":8000 chromadb/chroma:latest >/dev/null
fi
echo "[chroma] running ($CHROMA_CONTAINER on :$CHROMA_PORT)"

# --- Local model servers (skipped if the port is already in use) ---
for f in "$LLAMA_SERVER" "$CHAT_MODEL" "$EMBED_MODEL"; do
  [ -f "$f" ] || { echo "[llama] missing file: ${f:-<embedding model not found>} (set LLAMA_SERVER / CHAT_MODEL / EMBED_MODEL)"; exit 1; }
done
port_busy() { ss -ltn 2>/dev/null | grep -q ":$1 "; }
if port_busy "$CHAT_PORT"; then echo "[llama] chat model: :$CHAT_PORT already in use, reusing"
else start llama-chat  "$ROOT" "$LLAMA_SERVER" -m "$CHAT_MODEL"  --host "$CHAT_HOST" --port "$CHAT_PORT"  -ngl "$GPU_LAYERS" -c "$CHAT_CONTEXT"; fi
if port_busy "$EMBED_PORT"; then echo "[llama] embeddings: :$EMBED_PORT already in use, reusing"
else start llama-embd  "$ROOT" "$LLAMA_SERVER" -m "$EMBED_MODEL" --port "$EMBED_PORT" --embeddings -ngl "$GPU_LAYERS"; fi
if [ -f "$VISION_MODEL" ] && [ -f "$VISION_MMPROJ" ]; then
  export LOCAL_VISION_URL="${LOCAL_VISION_URL:-http://localhost:$VISION_PORT/v1}"
  if port_busy "$VISION_PORT"; then echo "[llama] vision model: :$VISION_PORT already in use, reusing"
  else start llama-vision "$ROOT" "$LLAMA_SERVER" -m "$VISION_MODEL" --mmproj "$VISION_MMPROJ" --port "$VISION_PORT" -ngl "$VISION_GPU_LAYERS" -c 4096 -np 1 --image-max-tokens 1024; fi
else
  echo "[llama] no vision model found: images can't be indexed (see \"Images\" in README.md)"
fi

# --- Launch ---
start backend  "$ROOT/backend"     .venv/bin/python manage.py runserver 0.0.0.0:$BACKEND_PORT
start rag      "$ROOT/rag-backend" npx tsx src/app-server.ts
start langgraph "$ROOT/rag-backend" npx @langchain/langgraph-cli dev --port "$LANGGRAPH_PORT" --no-browser
start frontend "$ROOT/frontend"    npm run dev

echo
echo "  Backend:  http://localhost:$BACKEND_PORT/swagger/"
echo "  RAG:      http://localhost:$RAG_PORT/health"
echo "  Studio:   https://smith.langchain.com/studio?baseUrl=http://localhost:$LANGGRAPH_PORT"
echo "  Models:   chat :$CHAT_PORT, embeddings :$EMBED_PORT"
[ -z "${GATEWAY_URL:-}" ] || echo "  Gateway:  $GATEWAY_URL (chat goes here, not straight to the chat model)"
echo "  Frontend: http://localhost:3000"
echo "  Press Ctrl+C to stop everything."
echo

wait -n "${pids[@]}"
echo "A service exited; shutting down the rest."
