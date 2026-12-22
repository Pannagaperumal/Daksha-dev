# Daksha: Performance and Hardware Options

Notes for discussing how Daksha runs on different hardware, and how to make it faster on a laptop without a dedicated GPU.

## 1. What runs where

Daksha runs entirely on the local machine (no cloud AI service). Two small AI models do the heavy work, plus an optional third that reads images:

| Component | Role | Runs on |
|---|---|---|
| Chat model (1.5B parameters, quantised) | Writes answers, builds the cards | GPU if available, otherwise CPU |
| Embedding model (300M parameters) | Turns documents and questions into searchable vectors | GPU if available, otherwise CPU |
| Vision model (Qwen3-VL 2B, quantised), optional | Turns an uploaded image into text, once, at upload | Image encoder on the GPU if available, the rest on CPU (default) |
| Chroma, Django API, RAG server, web frontend | Storage, uploads, search, UI | CPU (lightweight) |

Memory need is small: the chat and embedding models take about 1.5 GB, and the rest of the stack about 2 to 3 GB. The vision model adds about 3.4 GB of RAM when it runs on CPU only. A 16 GB machine is enough; without the vision model it is comfortable.

**What each kind of upload costs.** Everything becomes text at upload, so asking questions costs the same whatever the source was.

| Source | Extra work at upload | AI model used |
|---|---|---|
| PDF, text file | Read the text, then embed it | Embedding only |
| Web link | Download the page once (up to 10 MB), keep its text, then embed it | Embedding only |
| Image | Read by the vision model, then embed the result | Vision, then embedding |

## 2. Measured speed: GPU vs CPU only

Measured on the development machine (12-core CPU, NVIDIA Quadro T1000 4 GB). Same prompt (about 375 tokens), cold run, prompt cache off.

| Step | With GPU | CPU only | Slower on CPU by |
|---|---|---|---|
| Time to first word | about 1.1 s | about 4.0 s | about 3.7x |
| Answer speed | 81 tokens/s | 17 tokens/s | about 4.8x |
| Full 100-token answer | 2.3 s | 10.1 s | about 4.4x |
| Cards (steps, comparison, key facts) | 3.0 s | 27 s | about 9x |
| Embedding one question | 62 ms | 655 ms | about 10x |
| Indexing a 16-chunk PDF at upload | 0.95 s | 7.5 s | about 8x |

### Images and links

Measured on the same machine in December 2026, one run each, so treat these as indicative.

| Step | Encoder on GPU, rest on CPU (default) | CPU only |
|---|---|---|
| Read a simple receipt image (1000 x 600, 6 lines of text) | 9 to 15 s | about 55 s |
| Read a dense newspaper front page | about 31 s | over 60 s (not run to the end) |
| Add a long Wikipedia article by link (26 KB of text) | about 3 s, including the download | not measured |

With the whole vision model on the GPU it writes about 67 tokens/s instead of about 15.

**GPU memory is the limit on a 4 GB card:**

| Model | GPU memory |
|---|---|
| Chat | about 1.2 GB |
| Embedding | about 0.35 GB |
| Vision, default (`VISION_GPU_LAYERS=0`) | about 0.9 GB |
| Vision, fully on the GPU (`VISION_GPU_LAYERS=99`) | about 2.4 GB |

With vision fully on the GPU, the three did not fit in 4 GB and the chat model failed to start. That is why the default keeps most of it on the CPU. Use `99` on a card with 6 GB or more.

### What the numbers mean

On CPU the answer still streams word by word at roughly reading speed, so it stays usable. The cards are the part that becomes too slow.

## 3. Target laptop (no dedicated GPU)

Lenovo IdeaPad Slim 5: AMD Ryzen 7 7735HS (8 cores / 16 threads), 16 GB RAM (13.3 GB usable), integrated Radeon 680M, Windows 11.

- It can run Daksha. Memory is not a constraint for PDFs, links and text. The vision model adds about 3.4 GB, which fits but leaves less room.
- Reading images will be the slowest step: about a minute per simple image on the development machine's CPU, not measured on the laptop. It happens once per image, at upload.
- It will run in the CPU-only mode, but on a newer and faster CPU than the one used for the CPU-only column above (see the comparison below). Real numbers have **not been measured on that laptop**.
- CUDA (NVIDIA) is not available. The integrated Radeon can only be used through llama.cpp's Vulkan build, and it is not certain to beat the CPU for models this small.

### Development machine vs the client's laptop: what changes

| | Development machine | Client laptop | What it means |
|---|---|---|---|
| CPU | Intel Core i7-9750H (2019), 6 cores / 12 threads | AMD Ryzen 7 7735HS (2023), 8 cores / 16 threads | Newer design and more cores: CPU-only work should be noticeably faster on the client laptop than in my CPU-only test |
| Memory speed | DDR4 (up to 2666 MT/s for this CPU) | DDR5-6400 | Writing an answer is limited by memory speed, so this helps the client laptop most |
| GPU | NVIDIA Quadro T1000, 4 GB dedicated, CUDA | Radeon 680M integrated, 2 GB, shares system RAM, no CUDA | The fast "With GPU" column **cannot be reproduced** on the laptop. The integrated graphics may help a little via Vulkan, unproven |
| RAM | 30 GB | 16 GB (13.3 GB usable) | Enough for this stack, but less headroom: keep other apps closed. WSL2 caps itself at 8 GB by default |
| Operating system | Ubuntu 24.04 (everything tested here) | Windows 11 | Needs WSL2 or a PowerShell launcher. The Windows route is **not yet tested** |
| Docker (for Chroma) | Docker on Linux | Docker Desktop on Windows | Docker Desktop has licence terms for larger companies. Chroma can instead run without Docker |
| Model size that is practical | Up to about 3B parameters on the GPU | About 1.5B (7B would fit in RAM but run at roughly 5 to 8 tokens/s) | Answer quality on the laptop stays at the small-model level |

**Estimated position of the client laptop** (not measured):

- **Faster than the development machine's CPU-only results.** Roughly 1.5x to 2.5x, because of the newer CPU, two more cores and much faster memory. That would put a 100-token answer at about 4 to 6 seconds, with the first words after about 2 to 3 seconds, instead of 10 and 4.
- **Slower than the development machine's GPU results.** Roughly 2x to 3x slower than the "With GPU" column.
- **Cards remain the weak spot.** Even at 2.5x faster, the card step would take about 10 seconds on CPU. Keeping them off or on-demand is still advisable.

**Trade-offs of moving from the development setup to the client's:**

1. **Speed for portability.** The laptop needs no extra hardware, but gives up the sub-3-second responses seen on the development GPU.
2. **Quality is capped by hardware.** Without a dedicated GPU, the practical model stays small, so card accuracy and comparisons stay limited. A bigger model needs a dedicated GPU (roughly 6 to 8 GB or more) or a small server.
3. **Setup effort.** The development machine runs everything with one script. The laptop needs WSL2 (or a native Windows launcher), and Docker or a Docker-free Chroma.
4. **Less memory headroom.** Fine for this stack. Running the models (especially with the vision model) plus several browser tabs and other apps on 13 GB usable is where it could get tight.
5. **Demo risk.** What the client sees on the laptop will feel clearly slower than what is shown on the development machine. Set expectations, or demo on the laptop itself.

**If the client needs GPU-like speed**, the realistic options are a machine with a dedicated NVIDIA GPU (6 GB or more) or a small local server that the laptop connects to. Neither is needed for a first version.

## 4. Options to make it faster on the laptop

Ordered by payoff for effort. Impact figures are **estimates** based on the measurements above, not measurements on the laptop.

| # | Change | Effect | Cost / trade-off |
|---|---|---|---|
| 1 | Turn the cards off (`CHAT_CARDS=off`), or generate them only when the user clicks a "Show as cards" button | Removes about 27 s of extra model work per answer | Cards become optional. The button is a small code change |
| 2 | Shorter prompt (`RETRIEVAL_K` = 1 or 2, trimmed instructions) | First word arrives sooner; time scales with prompt length (about 1 s per 95 tokens on CPU) | Comparisons across documents see fewer passages |
| 3 | Cap answer length (`CHAT_MAX_TOKENS` = 100 to 120) | Long answers finish sooner | Shorter answers |
| 4 | Plug the laptop in and use Windows "Best performance" power mode | Can nearly double speed on a Ryzen laptop | None |
| 5 | Smaller chat model (for example a 0.5B model) | Roughly 2 to 3x faster | Noticeably lower answer quality; weaker cards |
| 6 | Run the model server with all 8 real cores and flash attention (`-t 8 -fa`) | Modest gain | None |
| 7 | Production frontend build instead of the dev server; skip the LangGraph Studio process | Frees CPU and RAM for the models | Needs a build step; Studio is only for debugging |
| 8 | Leave the vision model out if images are not needed (don't download it) | Frees about 3.4 GB of RAM; no effect on answer speed | Images can't be indexed |
| 9 | Try the Radeon 680M via llama.cpp's Vulkan build (native Windows) | Possibly faster prompt processing | Unproven here: benchmark first. Needs a Windows launcher script |

Items 1 to 4 and 7 together could plausibly bring a typical answer to around 3 to 5 seconds on the client laptop, with the first words appearing after 1.5 to 2.5 seconds (this already includes the laptop's faster CPU, see section 3). Items 5 and 9 are for if that is still too slow.

## 5. Running on Windows

`run-all.sh` is a bash script. On Windows there are two routes:

1. **WSL2 (Ubuntu inside Windows), recommended to start.** The script works as is with `GPU_LAYERS=0`. Docker Desktop is needed for Chroma (or run Chroma without Docker). CPU only. By default WSL2 uses half the RAM (8 GB), which is enough without the vision model; raise the limit in `.wslconfig` if you use images.
2. **Native Windows.** Required to try the integrated Radeon via Vulkan. Needs a PowerShell version of the launcher.

## 6. Settings that control this

All in a single `.env` file at the project root (see `.env.example`):

| Setting | Meaning | Default |
|---|---|---|
| `CHAT_CARDS` | `on` / `off`: extra cards after each answer (one more model call) | `on` |
| `RETRIEVAL_K` | Passages fetched per question | `2` |
| `CHAT_MAX_TOKENS` | Maximum answer length | `200` |
| `GPU_LAYERS` | Model layers on the GPU (`0` = CPU only) | `99` |
| `CHAT_CONTEXT` | Chat model context window (tokens) | `4096` |
| `VISION_GPU_LAYERS` | Vision model layers on the GPU (`0` = image encoder only, `99` = all) | `0` |
| `VISION_MODEL`, `VISION_MMPROJ` | Vision model files. If they are missing, images are off and everything else works | `~/models/...` |
| `CHAT_MODEL`, `EMBED_MODEL`, `LLAMA_SERVER` | Model and server file paths | auto-detected |
| `*_PORT` | Ports for each service | see file |

## 7. Known limitations (for transparency)

- **Cards come from a small model.** Layouts (steps, comparison, callout, key facts) are chosen and filled in by a 1.5B model. Details can occasionally be merged, missed or imprecise, so the answer text and the source PDF remain the authority. A larger model improves this with no code change.
- **Comparison rows may not line up** when the documents have different fields.
- **Image text is written by a small model.** Clear, large text was read correctly in testing. On a dense newspaper page it got the date wrong and made up small print it could not read. Check the original image before relying on a detail.
- **Questions are answered from the image's text, not the image.** Details the model did not write down at upload can't be asked about later.
- **Links are a snapshot.** The page is read once when added. Pages that need a login or build their content with JavaScript can't be read.
- **Not supported yet:** audio, video, Word files, and pictures inside PDFs. Scanned PDFs have no text to read; upload the pages as images instead.
- **PDF indexing:** the PDF reader sometimes fails its first attempt on a valid file, so it is now retried once automatically.
- **Authentication is off.** This is a single-user local app; add authentication before exposing it on a network.
- **Speeds on the target laptop are estimates** until measured there.

## 8. Suggested next steps

1. Run a 5-minute benchmark on the target laptop to replace the estimates in section 4 with real numbers, including one image upload.
2. Decide on cards: always on, off, or on-demand.
3. Decide on the Windows route (WSL2 first, native only if the integrated graphics proves worthwhile).
