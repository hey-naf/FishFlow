# FishFlow (v4.21.0)

FishFlow is a high-performance Google Chrome Side Panel extension designed to automate text-to-speech (TTS) voice generation and batch downloads directly on [fish.audio](https://fish.audio). It only connects on a text-to-speech page (`https://fish.audio/app/text-to-speech/*`).

It splits large scripts into optimized, customizable character limits, updates the web page editor, triggers rendering, and automatically downloads the resulting files with structured indexes (e.g. `Hook-001.mp3` or `001.mp3`).

---

## ✨ Key Features

- **Side Panel Interface**: Integrated into the Chrome Side Panel (`sidePanel` API) for seamless multitasking alongside the webpage.
- **Bulk Script File Uploads**: Directly upload text scripts (`.txt`, `.md`, and `.docx` Word Documents) to automate complete audiobooks or long narrations.
- **Smart Text Splitting**: Automatically divides input scripts by character limit, prioritizing paragraphs and sentences to prevent voice rendering breaks.
- **Apple-Style resizable UI**: Sleek dark mode design with vertically resizable textarea and scroll previews.
- **Automatic Sequence Renaming**: Intercepts browser download events using background service workers to save files cleanly with customizable file naming, prefixes, and separators (e.g. `Hook-001.mp3`, `001.mp3`).
- **Duplicate & Sort Batches**: Copy a batch's text and settings back into the queue, and flip the Queue between oldest-first and newest-first display.
- **Add to Queue & Chaining**: Start a batch when the queue is idle, or schedule it behind the current run. Queued batches start automatically when the batch in front of them finishes. Use **Run next** to schedule a batch behind active work, **Pause queue** to hold automatic progression, and **Exclude** to park a batch without changing chunk state. **Queue** restores it, keeping completed chunks saved and making unfinished chunks eligible again.
- **Narrator Picker**: Batch Settings records which fish.audio voice a batch belongs to, picked from a list with the voices' avatars (`Avoid`, `Kurzgesagt`, `Alhaitham`, `SleepyCatHey? WHAT`, `Adrian`, `LUM3 YT - Frugal Shopper`, plus any you add to `narrators.js`). `Avoid` is the default storyteller; `Kurzgesagt` sits second in the list and is billed at 1x credits, as is `Alhaitham`, while `SleepyCatHey? WHAT` billed 2x for the same text. Before anything is queued the panel compares that choice with the `modelId` in the fish.audio tab's URL — taskId/version tails are ignored — and stops a mismatch with *Wrong speaker selected on fish.audio*: **Go Back** cancels, **Proceed** switches the dropdown to the page's voice and submits with it.
- **Start Number**: Set in Batch Settings, this picks the first saved file number for a batch (13 saves `013`, `014`, …) without changing how the page numbers chunks.
- **Popup Recovery**: Detected dialogs are dismissed by replicating the Escape key, then the chunk is retried once automatically. Any chunk still failed gets one automatic second pass when the batch ends.
- **Log Export**: Download the full activity log as a text file named with the extension version, 12-hour time, and date.
- **Interactive Chunk List**: Drag-to-resize preview drawer, individual deletion toggles, and live progress indicators (grey dot = pending, pulsing blue dot = rendering, green dot = completed).
- **TurboFlow-style Queue & Logs**: Each batch card is a number badge, a boxed prefix chip, done/total and a state word over one muted facts line — no stacked pills. Above the cards sits a single counts line (only the numbers that are not zero) with a compact Pause/Resume control; a state line appears only when the queue cannot move on its own (paused, panel closed, no matching fish.audio tab, wrong voice). Global Retry Failed / Stop / Sweep Stuck sit in a sticky bar below, with Clear finished and the Trash beside them. The Logs tab uses filter pills, search, icon actions and a flat monospace console.
- **Desktop Notifications**: A native Windows toast reports each finished batch with its ready/failed counts, says when the whole queue is complete, and raises a distinct *out of credits* toast when a batch is cut off mid-run. Toasts clear after 2 seconds, and clicking one brings that Chrome profile forward on the tab that ran the batch — handy when several profiles are running in parallel. Can be switched off in Settings.
- **Background Automation Tracking**: Runs automation smoothly in the background even if you switch browser tabs, showing connection status alerts (`Connected (BG)`).
- **Programmatic Credit Monitoring**: Automatically checks and displays your remaining voice credits directly inside the Side Panel, with auto-click syncing and warning thresholds for insufficient balance.

---

## 🚀 Installation Guide

Since this is a custom extension, install it unpacked in developer mode:

1. Download or clone this repository to your computer.
2. Open Google Chrome and navigate to `chrome://extensions/`.
3. Enable **Developer mode** in the top right corner.
4. Click **Load unpacked** in the top left.
5. Select the extension folder containing `manifest.json`.

---

## 📖 How to Use

1. Open a fish.audio text-to-speech page (`https://fish.audio/app/text-to-speech/...`) and choose your voice model.
2. Click the extension icon in your Chrome toolbar to open the **FishFlow** Side Panel.
3. Choose your input tab:
   - **📝 Text Input**: Type or paste raw scripts directly into the box. Dropping **one** script file loads it into the box to edit; dropping **two or more** opens a review sheet that turns each file into its own batch — its own prefix from the filename, the current Batch Settings, run in the order shown — which you can reorder or trim before anything is queued. Hold **Shift** to merge several files into one script instead.
   - **📁 File Upload**: Drag and drop a text, markdown, or Word document.
4. Customize parameters in the settings drawer:
   - **Split Mode**: Smart Splitting (by sentences) or Hard Limit (exact boundary).
   - **Chunk Limit**: Set target characters per chunk (e.g., 500 chars).
   - **Rename Prefix**: Set the naming pattern.
5. Use the toolbar under the script box: **Start** (the circular arrow) begins the batch now, and **Add to Queue** lines it up behind the current run. In the Queue, **Run next** schedules a batch after active work, **Pause queue** pauses automatic progression, and **Exclude** parks queued work without changing its chunk state. **Queue** restores the batch, keeping completed chunks and making unfinished chunks eligible to run. The broom cleans Cut headers and markdown in place; the bin clears the text. Let the extension generate and download your batch files!

---

## 🛠️ Tech Stack

- **Extension Framework**: manifest v3 (Chrome Extensions)
- **Frontend Logic**: Vanilla JS, HTML5, Custom CSS3 Variables (Dark Mode)
- **Background Tasks**: Chrome Background Service Worker (`background.js`)
- **Document Parsers**: Integrated [Mammoth.js](https://github.com/mwilliamson/mammoth.js) for Word `.docx` binary extraction.
- **State Management**: Local Chrome Storage Sync (`chrome.storage.local`).

---

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](file:///G:/EXTENSIONS/Fish%20Audio%20Automator/LICENSE) file for details.
