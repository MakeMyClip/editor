<p align="center">
  <img src="./logo.png" alt="MakeMyClip Editor" width="128" />
</p>

<h1 align="center">MakeMyClip Editor</h1>

<p align="center"><b>FFmpeg you can talk to.</b><br/>
The open-source AI video editor for Claude Code and any MCP client: remove silence, edit by transcript, add captions, and export to Final Cut Pro, DaVinci Resolve or Premiere Pro. Everything runs on your machine.</p>

<p align="center">
  <a href="https://skills.sh/makemyclip/editor"><img src="https://skills.sh/b/makemyclip/editor" alt="skills.sh"></a>
  <a href="https://www.npmjs.com/package/@makemyclip/editor"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fapi.npmjs.org%2Fdownloads%2Fpoint%2Flast-week%2F%40makemyclip%2Feditor&query=%24.downloads&label=npm&labelColor=CB3837&color=CB3837&logo=npm&logoColor=white" alt="npm weekly downloads"></a>
  <a href="https://glama.ai/mcp/servers/MakeMyClip/editor"><img src="https://glama.ai/mcp/servers/MakeMyClip/editor/badges/score.svg" alt="MakeMyClip/editor on Glama"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/node-%E2%89%A524-brightgreen" alt="Node 24+"></a>
  <img src="https://img.shields.io/badge/tests-2158%20passing-brightgreen" alt="Tests: 2158 passing">
</p>

<p align="center">
  <img src="./docs/hero.png" alt="A request to cut pauses and add captions, the reply, and the editor's monitor and timeline. Works in ChatGPT desktop with local Codex." width="720" />
</p>

## Try it first

```bash
npx -y --allow-scripts=ffmpeg-static @makemyclip/editor@latest demo
```

You need Node 24 or later, and no footage, API key or whisper.cpp. The demo makes two sample clips and edits them while you watch in your browser: pauses cut, zooms, captions, a hook card and an end card. Then it hands you the mp4.

<sub>On Linux, the FFmpeg that npm installs can't draw text. Install FFmpeg too (`sudo apt install ffmpeg` on Debian or Ubuntu), or the demo leaves out the captions and cards.</sub>

<sub>If the demo can't find FFmpeg because an earlier run with npm 12 skipped its download, it prints the commands that fix it.</sub>

**MakeMyClip Editor is a free, open-source (MIT) video editor that AI agents drive.** You ask Claude to edit a recording; it calls the editor's tools, and FFmpeg and a local whisper.cpp do the work on your computer. It ships as a Claude Code skill, the `clip` CLI, an MCP server, and a browser timeline editor. No cloud upload, no account, no API key, no telemetry, no generative AI.

> *"Cut the repeated takes and the pauses out of talk.mp4, caption it, and give me a DaVinci Resolve project."*
>
> Claude transcribes the recording locally, cuts the earlier take of each repeated phrase and the silences, captions the speech, flags any cut that may clip a word, and writes `talk.xml` with the captions in `talk.srt`. Each edit is one undoable step on a timeline you can open in the browser and take over.

## See it work

Both videos are MakeMyClip Editor's own mp4 exports, re-encoded only to fit GitHub's 10 MB limit.

https://github.com/user-attachments/assets/1e572561-58d0-49f6-8556-2b02a163c4a7

> *"Cut my false start and the pauses, caption it with the spoken word highlighted, punch in on the key lines, add my name tag and an end card, and make it vertical."*

Tools used: `remove-retakes` and `silence` for the cuts, then the `talking-head` recipe (hook push-in, name tag, punch-in, end card), `sentence-highlight` captions and a second `punch-in`.

https://github.com/user-attachments/assets/9f38389b-8983-43d6-aa87-ddbf21011fcf

> *"Put the call together: her answer starts under his question (a J-cut), and his reaction comes in while she finishes her line (an L-cut)."*

Tools used: five lines from two recordings, `silence` on each, then `split-edit J` into her answer and `split-edit L` into his reaction.

<sub>Demo footage is AI-generated: stills by ChatGPT, video and voices by Veo 3.1. The people aren't real.</sub>

---

## What it does

Version 0.8.0 turns a raw talking-head recording into a clean, captioned cut: vertical or square for social at an even loudness, or a project that opens in a pro editor:

| Feature | What it does | CLI |
|---|---|---|
| **Remove silence** | Cuts the pauses out of a recording, with a sensitivity control and a dry run | `clip timeline silence` |
| **Local transcription** | Word-level transcript with timeline times, from whisper.cpp on your machine | `clip timeline transcribe` |
| **Edit by transcript** | Cuts a range of words out of a clip | `clip timeline cut-words` |
| **Remove repeated takes** | Cuts the earlier take of each phrase said twice in a row | `clip timeline remove-retakes` |
| **Captions** | Burned-in captions timed to the words, as short phrases or one word at a time; they follow your later cuts | `clip timeline captions` |
| **Caption styles** | Ready short-form looks: outlined yellow words, white on a box, the spoken word highlighted (in capitals or sentence case) or on a box, or one big word that pops in; any installed font by name, with outline, shadow and capitals | `clip timeline captions --style` |
| **Reframe** | Turns a landscape cut into 9:16, 1:1 or 4:5, filling the frame and choosing the part that shows; zoom and position per clip | `clip timeline reframe` |
| **Blurred fill** | Shows a clip of another shape whole over a blurred, darkened copy of itself instead of bars: a landscape clip in 9:16, or a phone video in 16:9 | `clip timeline reframe 9:16 --fit blur` |
| **Loudness** | Evens out the exported mp4's volume to a target (-14 LUFS for YouTube, Shorts, Reels and TikTok; -16 for podcasts), measured in two passes | `clip timeline loudness` |
| **Platform targets** | Readies a timeline for TikTok, Reels, Shorts or YouTube in one edit: the canvas, how the picture fills it and, where the platform asks for one, the frame rate, plus the editor's -14 LUFS, with a warning when the video runs too long for it | `clip timeline target` |
| **Shorts from a long recording** | Turns ranges of words from a long recording into a vertical short on a timeline of its own: captioned, at -14 LUFS, with the cuts already made on the recording; the long cut stays as it is | `clip timeline short` |
| **Editing presets** | Named moves over a stretch of the timeline: punch-in, push-in and pull-back zooms with cuts moved into nearby pauses, a name tag that says who is talking, a hook title over a short's first seconds, and an end card after the picture | `clip timeline preset` |
| **Starter recipes** | Zooms on the lines you pick, styled captions, and an end card in one edit. `talking-head` and `explainer` also add a name tag. | `clip timeline recipe` |
| **J- and L-cuts** | Lets the sound run across a cut: the next clip's picture comes in before its sound (L) or its sound before its picture (J), timed to the phrases in the transcript | `clip timeline split-edit` |
| **Cut check** | Flags cuts where a word may be clipped, with a contact sheet of the frames on each side | `clip timeline check` |
| **Export to Final Cut Pro** | FCPXML 1.10 project | `clip timeline export --format fcpxml` |
| **Export to Premiere Pro and DaVinci Resolve** | Final Cut Pro 7 XML project, captions as `.srt` files | `clip timeline export --format xmeml` |
| **Render** | mp4 of the finished cut | `clip timeline export` |

All of it works from chat (the Claude Code skill or the MCP server), the CLI, and the browser UI; the cut check, J- and L-cuts, caption styles, editing presets, starter recipes and platform targets aren't in the UI yet. The [example gallery](https://github.com/MakeMyClip/editor/blob/main/docs/gallery.md) shows each caption style, editing preset, J- and L-cut and starter recipe on a sample video, and the [example scripts](https://github.com/MakeMyClip/editor/tree/main/docs/examples) run each recipe, or cut a short, on your own recording. Every edit is one step on a non-destructive timeline that `undo` and `redo` walk through. Underneath sit [19 single-file FFmpeg tools](#all-19-tools) for everything else: trim, split, concat, transitions, text and title cards, zoom/pan, overlay, speed, color, chroma key, stabilize, and render.

---

## Install in 30 seconds

**As a [Claude Code](https://claude.com/claude-code) skill** (chat-driven, no global install):

```bash
npx skills add MakeMyClip/editor
```

Or install it as a **Claude Code plugin** from this repo's marketplace, inside Claude Code:

```text
/plugin marketplace add MakeMyClip/editor
/plugin install makemyclip-editor@makemyclip
```

Or as a **Codex plugin**, from your terminal:

```bash
codex plugin marketplace add MakeMyClip/editor
codex plugin add makemyclip-editor@makemyclip
```

**As a Google Antigravity plugin**

```bash
agy plugin install https://github.com/MakeMyClip/editor
agy plugin list
```

Check that `makemyclip-editor` lists the `editor` skill. With Node 24 or later installed, try asking Antigravity “Cut the pauses from talk.mp4 and export a new MP4.” The skill runs the CLI directly and needs no MCP setup. For speech captions, follow the local transcription instructions below.

**As a CLI** (for scripts and CI):

```bash
npm i -g --allow-scripts=ffmpeg-static @makemyclip/editor
clip --help
```

**As a browser UI** (dark visual timeline editor):

```bash
clip ui   # opens http://127.0.0.1:5573
```

**As a Claude Desktop extension** (one click, no Node or config file):

1. Install FFmpeg: `brew install ffmpeg` on macOS, `winget install Gyan.FFmpeg` on Windows.
2. Download [`makemyclip-editor.mcpb`](https://github.com/MakeMyClip/editor/releases/latest/download/makemyclip-editor.mcpb) and double-click it, or drag it into Claude Desktop.

Put your videos in the extension's **Media folder** (by default `Documents/MakeMyClip`); the editor reads and writes only there. The extension doesn't include FFmpeg (see [License](#license)): it finds the one Homebrew, MacPorts, winget, Scoop or Chocolatey installed, or you pick it in the extension's settings, along with the optional whisper model.

**As an MCP server** (drive it from Claude Desktop / Cursor / Codex / any MCP client — no API key, on the plan you already have):

```jsonc
// claude_desktop_config.json → "mcpServers"
{
  "makemyclip-editor": {
    "command": "npx",
    "args": ["-y", "--allow-scripts=ffmpeg-static", "@makemyclip/editor", "mcp"],
    "env": {
      "MAKEMYCLIP_WORKSPACE": "/path/to/your/media",
      "MAKEMYCLIP_WHISPER_MODEL": "/path/to/ggml-base.en.bin"
    }
  }
}
```

**Codex** reads the server from `~/.codex/config.toml`. Add this entry with your own paths.

```toml
[mcp_servers.makemyclip-editor]
command = "npx"
args = ["-y", "--allow-scripts=ffmpeg-static", "@makemyclip/editor@latest", "mcp"]
env = { MAKEMYCLIP_WORKSPACE = "/path/to/your/media", MAKEMYCLIP_WHISPER_MODEL = "/path/to/ggml-base.en.bin" }
```

`--allow-scripts=ffmpeg-static` lets npm 12 run the script that downloads FFmpeg. Older versions of npm run it anyway.

Keep `@latest` when working in this repository. Without it, `npx` can select the checkout and fail with `clip: command not found`.

**ChatGPT desktop** supports editing and export in [local Codex mode](https://github.com/MakeMyClip/editor/issues/76). The app [shares the configuration](https://learn.chatgpt.com/docs/extend/mcp) above with the Codex CLI and IDE extension. In **Settings → MCP servers**, select **Restart**. In a local Codex chat, type `/mcp` to check for `makemyclip-editor`, then ask it to run `doctor`. Desktop Chat and Work remain unverified. [ChatGPT on the web](https://learn.chatgpt.com/docs/extend/mcp#use-mcp-backed-tools-in-chatgpt-web) doesn't read this local file.

It is listed in the [official MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.MakeMyClip/editor) as `io.github.MakeMyClip/editor`, so MCP clients that browse the registry can install it from there. The Claude Code skill auto-discovers triggers and shells out via `npx -y` on demand. The MCP server exposes the timeline tools (show / edit / check / transcribe / undo / redo / export), a `doctor` setup check and a `fonts` list of recommended caption fonts over stdio; media stays confined to `MAKEMYCLIP_WORKSPACE`, and `MAKEMYCLIP_WHISPER_MODEL` is only needed for transcription and captions. Everything runs locally and offline — no API key.

**Optional: local transcription** (for editing by transcript, removing retakes, and captions):

```bash
brew install whisper-cpp   # macOS; other platforms: https://github.com/ggml-org/whisper.cpp
export MAKEMYCLIP_WHISPER_MODEL=/path/to/ggml-base.en.bin
```

Download a model such as `ggml-base.en.bin` from [huggingface.co/ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp), and set `MAKEMYCLIP_WHISPER_PATH` if `whisper-cli` isn't on your `PATH`. The editor never downloads a model itself.

**Check your setup:**

```bash
npx -y --allow-scripts=ffmpeg-static @makemyclip/editor doctor   # add --json for a machine-readable report
```

It checks Node, which FFmpeg runs and whether it can draw text and captions, the workspace, a caption font, and the optional whisper.cpp and model, and prints the fix for anything missing. In Claude Desktop or another MCP client, ask "is my setup OK?" and Claude runs the same check.

---

## Quick start: clean up a talking-head recording

In Claude Code (with the skill) or Claude Desktop (with the MCP server), ask:

> *Clean up talk.mp4: remove the repeated takes and the pauses, add captions, check the cuts, then export an mp4 and a Final Cut Pro project.*

The same steps from the CLI:

```bash
clip timeline new
clip timeline add-media talk.mp4             # prints the clip id, e.g. clip_ec2f047d
clip timeline transcribe clip_ec2f047d       # each word with its time, plus repeated takes
clip timeline remove-retakes clip_ec2f047d   # cut the earlier take of each repeated phrase
clip timeline silence clip_ec2f047d          # cut the pauses
clip timeline captions                       # caption every transcribed clip
clip timeline reframe 9:16 --x 0.4           # vertical for Shorts / Reels / TikTok
clip timeline loudness -14                   # even out the volume on export
clip timeline check --sheet cuts.jpg         # flag cuts that may clip a word
clip timeline export talk-clean.mp4          # render the cut
```

To finish in a pro editor instead, skip `reframe` and run `clip timeline export talk.fcpxml` (Final Cut Pro) or `clip timeline export talk.xml` (Premiere Pro, DaVinci Resolve); a reframed cut exports as mp4 only.

A cut splits the clip into pieces: the first keeps its id, and `clip timeline show` lists the rest, so run `silence` on each piece you want tightened (in chat, the agent does this for you). `clip timeline undo` reverses any edit, but not `clip timeline new`, which starts over.

---

## Quick start: a long recording → vertical shorts

Each short is a timeline of its own, cut from the main timeline's clips, so the pauses and retakes you cut there stay cut. In Claude Code or Claude Desktop, ask:

> *Transcribe podcast.mp4 and cut the pauses. Then find the three strongest moments, 20 to 60 seconds each, and make each one a short.*

The same steps from the CLI:

```bash
clip timeline new
clip timeline add-media podcast.mp4                  # prints the clip id, e.g. clip_ec2f047d
clip timeline transcribe clip_ec2f047d               # transcribe it (once per file)
clip timeline silence clip_ec2f047d                  # cut the pauses on main
clip timeline transcribe --sentences | head -80      # one line per sentence: time, word indices, text
clip timeline short best-1 clip_ec2f047d 1400 1478 --x 0.4   # words 1400–1478 as a 9:16 short
clip timeline --timeline best-1 frame 3 check.jpg    # look at it; move --x if the speaker is off
clip timeline --timeline best-1 export best-1.mp4
clip timeline list                                   # main and every short
clip timeline export --all ./shorts                  # every short, as ./shorts/<id>.mp4
```

`short` cuts each edge inside the pause the audio shows there, keeping 0.1 s of room tone (where there's no clear pause it follows the transcript and warns), fills the 9:16 frame (`--x` picks the part that shows), sets -14 LUFS and burns in captions. Give several `<clipId> <from> <to>` ranges to join moments, in the order you give them. Any command takes `--timeline <id>` to work on a short, `clip timeline --timeline best-1 undo` takes the short apart again, and `short best-1 … --replace` rebuilds it.

Choose a layout when you make the short. The default is **Crop**.

```bash
clip timeline short full-view clip_ec2f047d 1400 1478 --layout blur
clip timeline short interview clip_ec2f047d 1400 1478 --layout split --bottom camera-b.mp4 --offset 0.5
```

**Blurred fill** keeps the whole picture visible over a blurred copy. **Split screen** puts the speaker on top and a second recording below, each filling half the frame. The top video supplies audio and captions. Both follow the same cuts. If the top video is at 12 seconds, an offset of `0.5` shows 12.5 seconds of the bottom video. The default offset is zero. The second video must cover every selected moment, including the padding around words. Use MP4 to keep both pictures.

In `clip ui`, select words in a clip's transcript and choose a layout. For **Split screen**, import a second recording and select it under **Bottom video**. Adjust **Offset (s)** if the cameras started at different times. Press **Make short** to open the short in a tab next to main. **Export all shorts** renders every one.

---

## Another example: a product demo from screen recordings

Five screen recordings → one polished product demo. Type this into Claude Code (or Claude Desktop, via the MCP server):

> *Import these five recordings. Trim each to the most interesting 8–12 seconds. Add black title cards saying "Demo 1: Inbox", "Demo 2: Search", "Demo 3: Compose", "Demo 4: Calendar", "Demo 5: Reports" between them. Concat in order. Render to 1080p mp4.*

The agent runs roughly `ingest × 5` → `trim × 5` → `add_title_card × 5` → `concat` → `render`. The final mp4 lands in your workspace folder, every step is appended to `session.json`, and `clip undo` takes back the last one.

Or skip the chat and do it from a script:

```bash
# trim, add_title_card, concat and render each print the path of the file they wrote.
clip trim demo1.mp4 5 20
trimmed="/path/it/printed.mp4"
clip add_title_card "$trimmed" "Demo 1: Inbox"
titled="/path/it/printed.mp4"
clip concat "$titled" demo2.mp4 demo3.mp4
joined="/path/it/printed.mp4"
clip render "$joined" mp4 23 fast 1920
```

Same registry, same session log, same output.

---

## All 19 tools

19 tools across 5 categories, four surfaces (Claude Code skill, CLI, browser UI, MCP server), one shared op log.

| Category | Tools |
|---|---|
| **Cut & arrange** | `trim`, `split`, `concat`, `transition` (12 kinds) |
| **Text & captions** | `add_text`, `add_title_card`, `add_captions` |
| **Visual primitives** | `transform`, `adjust`, `zoom_pan` (Ken Burns), `overlay`, `speed` |
| **Composites & specialty** | `highlight_reel`, `silence_remove`, `chroma_key`, `stabilize` |
| **Output & I/O** | `ingest`, `preview`, `render`, `add_audio` |

Plus four meta-ops not in the registry: `snapshot`, `undo`, `inspect`, `delete`.

The browser UI is a dark timeline editor: drag-drop import, a monitor (the composited frame at the playhead), an editable timeline (select a clip to trim / split / move / transition / remove, frame it (fill, zoom, position), cut its silences, or cut words and retakes from its transcript), the output shape (16:9, 9:16, 1:1 or 4:5) and loudness, captions from transcripts, one-click export (an mp4, or a project for Final Cut Pro, DaVinci Resolve or Premiere Pro), timeline undo/redo, snapshot, and keyboard shortcuts.

<p align="center">
  <img src="./docs/ui-screenshot.jpg" alt="The browser editor: imported clips, the monitor showing a captioned frame, and a timeline with video, title and caption tracks" width="720" />
</p>

---

## Why it exists

Existing tools force a tradeoff that doesn't need to exist:

- **iMovie / CapCut / DaVinci Resolve** — mouse-and-timeline desktops. Can't be driven by an agent, scripted in CI, or version-controlled.
- **Descript** — closed-source, cloud-based, rewrites audio with generative AI you can't inspect.
- **Runway / Pika / Luma** — generate video from text. Useful for VFX, useless for assembling a 90-second demo from recordings you already have.
- **Raw FFmpeg** — deterministic and free, but the surface is hostile to LLMs: cryptic filter graphs, no session model, no undo, no tool catalog.

MakeMyClip Editor closes the gap: **deterministic editing an agent can drive end to end (silence, transcript cuts, captions, export to pro editors) on a timeline it can inspect and a human can open and take over.**

<details>
<summary><b>Full comparison matrix</b> — features and use-cases vs. iMovie, Descript, Runway, raw FFmpeg</summary>

### Feature matrix

| Feature | MakeMyClip Editor | iMovie / CapCut | Descript | Runway / Pika | Raw FFmpeg |
|---|:---:|:---:|:---:|:---:|:---:|
| Agent-driven (chat to edit) | ✅ | ❌ | ⚠️ | ❌ | ❌ |
| Open-source (MIT) | ✅ | ❌ | ❌ | ❌ | LGPL/GPL |
| Local-only (no cloud) | ✅ | ✅ | ❌ | ❌ | ✅ |
| Deterministic output (no AI generation) | ✅ | ✅ | ✅ | ❌ | ✅ |
| Free forever | ✅ | ✅ | freemium | paid | ✅ |
| Programmable CLI | ✅ | ❌ | ❌ | API | ✅ |
| Visual timeline UI | ✅ | ✅ | ✅ | ✅ | ❌ |
| Snapshot & undo | ✅ | ✅ | ✅ | ⚠️ | ❌ |
| Inspectable session log (JSON) | ✅ | ❌ | ❌ | ❌ | ❌ |
| Works as a Claude Code skill | ✅ | ❌ | ❌ | ❌ | manual |
| Stream-copy for lossless cuts | ✅ | ⚠️ | ⚠️ | ❌ | ✅ |
| Zero telemetry | ✅ | ❌ | ❌ | ❌ | ✅ |

### Use-case matrix

| Job to be done | MakeMyClip Editor | iMovie / CapCut | Descript | Runway / Pika | Raw FFmpeg |
|---|:---:|:---:|:---:|:---:|:---:|
| Trim screen recordings to highlights | ✅ | ✅ | ✅ | ❌ | ✅ |
| Assemble a product demo from N clips + title cards | ✅ | ✅ | ⚠️ | ❌ | ⚠️ |
| Add script-provided timed captions | ✅ | ⚠️ | ✅ | ❌ | ⚠️ |
| Transcribe & edit video by its transcript | ✅ (local whisper.cpp) | ⚠️ | ✅ | ❌ | ❌ |
| Auto-cut silence from a recording | ✅ | ❌ | ✅ | ❌ | ⚠️ |
| Let speech run across a cut (J- and L-cuts) | ✅ (timed from the transcript) | ✅ (by hand) | ⚠️ (by hand, after detaching the audio) | ❌ | ⚠️ |
| Finish the cut in Final Cut Pro, Resolve or Premiere | ✅ | ⚠️ | ✅ | ❌ | ❌ |
| Chroma-key / green-screen compositing | ✅ | ⚠️ | ⚠️ | ⚠️ | ✅ |
| Generate b-roll / VFX shots from a prompt | ❌ | ❌ | ⚠️ | ✅ | ❌ |
| Multi-track audio mixing with effects | ❌ | ⚠️ | ✅ | ❌ | ⚠️ |
| Drive editing from an AI agent in natural language | ✅ | ❌ | ⚠️ | ⚠️ | ❌ |
| Run as a scriptable CI pipeline | ✅ | ❌ | ❌ | ⚠️ (API) | ✅ |
| Long-form (>30 min) with hundreds of clips | ⚠️ | ✅ | ✅ | ❌ | ✅ |
| Edit on Linux / headless / fully offline | ✅ | ❌ | ❌ | ❌ | ✅ |

Legend: ✅ great fit · ⚠️ works but not the best · ❌ doesn't fit.

**Honest summary:** MakeMyClip Editor is the right pick when you want deterministic, scriptable editing that an AI agent can drive end-to-end. Not the right pick for generative video (Runway), a hosted transcript editor with collaboration and AI voice features (Descript), or a heavy multi-track NLE (DaVinci, Premiere) — though it can hand its cut to one.

</details>

<details>
<summary><b>Architecture</b> — four surfaces, one composition document, one append-only op log</summary>

```
Claude Code  →  skill triggers  →  npx -y @makemyclip/editor <tool | timeline …>
                                           │
Browser UI   →  /api/tools/:name · /api/timeline/verbs  →  registry + verb layer
                                           │
Claude Desktop →  clip mcp (MCP server)  →  timeline verbs
                                           │
                                           ▼
                                  Tool handlers (TypeScript)
                                           │
                                           ▼
                                 FFmpeg subprocess (args as array, no shell)
                                           │
                   ┌───────────────────────┴───────────────────────┐
                   ▼                                                 ▼
        Composition document                              session.json
        (non-destructive timeline,                        (append-only op log
         op-log undo/redo)                                 of every tool call)
```

Two layers of state, by design. The **composition document** is the source of truth for assembled edits: a non-destructive, multi-track timeline that `clip timeline`, the browser UI, and the agent (the Claude Code skill or the `clip mcp` server) all mutate through one op-aware path, with a coupled op log that powers undo/redo. **`session.json`** is an append-only op log of every tool invocation — `{ id, tool, args, result, timestamp }` — written through the same `appendOp()` path by the single-file tools (`clip trim`, `/api/tools/:name`, …); it is the audit trail and recovery layer. Both layers are written through one serialized path, so any combination of human + agent edits stays consistent.

**Build a composition end-to-end** (CLI shown; the browser UI and the agent — Claude Code or MCP — drive the same document):

```bash
clip timeline new                       # start an empty composition
clip timeline add-media intro.mp4       # ingest + append a clip
clip timeline add-media demo.mp4
clip timeline transition <afterClipId> fade 0.5
clip timeline show                      # inspect tracks, clips, timings
clip timeline export final.mp4          # compile the document to a render
```

Every edit is undoable (`clip timeline undo` / `redo`, `clip timeline log`), and `clip timeline at <sec>` / `frame <sec>` give an agent read-only eyes on the document. Run `clip timeline --help` for the full subcommand list.

- **Language:** TypeScript (Node 24+) and React 19 (browser UI)
- **Timeline schema:** [Zod](https://zod.dev/) (shared with the [MakeMyClip.com](https://makemyclip.com) web app)
- **Subprocess:** [execa](https://github.com/sindresorhus/execa) — args as an array, no shell injection
- **FFmpeg:** downloaded by the `ffmpeg-static` install script when the npm package installs, unless install scripts are blocked or skipped, with a `MAKEMYCLIP_FFMPEG_PATH` override and an installed FFmpeg as the fallback (the Claude Desktop extension always uses an installed one)
- **Transcription:** optional, user-installed [whisper.cpp](https://github.com/ggml-org/whisper.cpp), run as a subprocess
- **MCP:** [`@modelcontextprotocol/sdk`](https://modelcontextprotocol.io/) — the `clip mcp` server (Claude Desktop / any MCP client)
- **UI:** Hono server + Vite + React, plain CSS

</details>

<details>
<summary><b>FAQ</b> — setup, capabilities, privacy, AI integration, comparisons, license</summary>

### Setup & installation

**Do I need FFmpeg installed separately?**
Usually not for the npm package, the CLI or the Claude Code skill: `ffmpeg-static` downloads an FFmpeg build for your platform in an install script when the package installs. Four cases need a step from you:

- **The install script was blocked or skipped**, for example by npm 12 or `--ignore-scripts`. The error and `clip doctor` print the commands for your kind of install:
  - With `npx`, find the editor's keys with `npm cache npx ls` and run `npm cache npx rm <key>` for each, then `npx -y --allow-scripts=ffmpeg-static @makemyclip/editor@latest doctor`. Without the first step, `npx` reuses the install that has no FFmpeg. If an MCP client starts the editor with `npx`, add the flag to its config too.
  - For a global install, run `npm install -g --allow-scripts=ffmpeg-static @makemyclip/editor`.
  - In a project, run `npm install-scripts approve ffmpeg-static` (npm 12), then `npm rebuild ffmpeg-static`.

  If npm is set to ignore scripts, also pass `--ignore-scripts=false`.
- **Windows on ARM.** There is no FFmpeg build to download, so the install fails: "No binary found for architecture" with `npm install`, no message with `npx`. Install FFmpeg (`winget install Gyan.FFmpeg`), then run the commands here with `--ignore-scripts` in place of `--allow-scripts=ffmpeg-static`, such as `npx -y --ignore-scripts @makemyclip/editor@latest demo`.
- **Text and captions on Linux.** The downloaded build can't draw them, so install FFmpeg (`sudo apt install ffmpeg` on Debian or Ubuntu); the editor finds it by itself.
- **The Claude Desktop extension.** It doesn't include FFmpeg, so install it first (`brew install ffmpeg` or `winget install Gyan.FFmpeg`).

For your own FFmpeg build (LGPL-only, custom codecs, hardware acceleration), set `MAKEMYCLIP_FFMPEG_PATH` to its path and the downloaded binary is ignored. `clip doctor` shows which FFmpeg runs.

**What platforms does it run on?**
macOS, Linux, and Windows — anywhere Node 24+ runs. The browser UI binds to `127.0.0.1` and needs no internet connection.

**Can I use it without Claude Code?**
Yes. The `clip` CLI and `clip ui` browser app are first-class surfaces, and `clip mcp` lets Claude Desktop (or any MCP client) drive it. Claude Code is one of several entry points — the editor is agnostic to which agent (or human) drives it.

**Does it require an API key?**
No — nowhere. The CLI, the browser UI, the Claude Code skill, and the MCP server all run with no API key. Agent-driven editing uses whichever Claude you already run (Claude Code, or Claude Desktop via MCP); the editor itself never calls a language model.

### Capabilities & limits

**Is it production-ready?**
This release is feature-complete for local editing — a dark timeline editor (view, edit, preview, export), silence removal, transcript editing, captions with ready styles, zoom presets, name tags, hook titles and end cards, J- and L-cuts, 9:16 / 1:1 / 4:5 reframing, loudness normalization, export to Final Cut Pro, DaVinci Resolve and Premiere Pro, 19 single-file tools, an MCP server, and 2158 tests passing. The API surface is still pre-1.0 (tool schemas may change in minor ways before 1.0). Use it for real work; pin a version in CI.

**What's the maximum video size or duration?**
No hardcoded limit. FFmpeg streams the file rather than loading it into memory, and the browser UI streams uploads to disk — multi-GB recordings work fine. This release isn't tuned for projects with hundreds of clips or runtime above 30 minutes; for those, drive the CLI directly.

**Does it support 4K, HDR, or vertical (TikTok / Reels) formats?**
Yes. 4K works out of the box. `clip timeline reframe 9:16` turns a landscape timeline vertical (also 1:1 and 4:5): the picture fills the frame, `--x` picks which part of it shows, and `clip timeline framing <clipId>` sets one clip's zoom and position. Vertical source footage edits as is on a vertical timeline (`clip timeline new --width 1080 --height 1920`). HDR pass-through works; deliberate HDR-to-SDR tone-mapping isn't a named tool yet.

### Privacy & data

**Does it send my video files anywhere?**
No. The editor makes zero network calls — period. The agent runs in Claude Code or Claude Desktop, not inside the editor, so nothing leaves your machine.

**Where does it store my files?**
In a local workspace folder — `$TMPDIR/makemyclip-editor` by default; override with `MAKEMYCLIP_WORKSPACE`. The folder holds input files, output files, `composition.json` (the timeline), `session.json` (the op log), and `snapshots/`. You can version-control the whole folder.

### Working with agents

**Which AI model does it use?**
No language model — the agent is whatever you already run: Claude Code, or Claude Desktop / Cursor via the MCP server. They call the editor's tools; the editor executes them deterministically with FFmpeg. Transcription, if you set it up, runs your local whisper.cpp with a model file you download.

**How does the agent know which tool to call?**
Each tool and timeline verb ships with a Zod input schema (parameter docs inline via `.describe()`) and a one-line description. The Claude Code skill and the MCP server expose that catalog to the agent; it reads the descriptions, picks a tool, and fills in the arguments.

**What if the agent makes a mistake?**
Undo it. Your source files are never changed, and edits can be undone, except `clip timeline new`, which starts the timeline over. In the browser editor, `⌘Z` takes back the last timeline edit, and **Undo** at the top the last file step, such as an import or a trim. On the command line, those are `clip timeline undo` and `clip undo`. Snapshot saves a named restore point for the file steps, and the entire workspace is a folder you can `git init`.

### License & comparisons

**Is it free?**
Yes — MIT-licensed, free forever for local editing. No paid tier, no signup, no upsell in the editor.

**What's the license situation with FFmpeg?**
The MakeMyClip Editor source code is [MIT](./LICENSE). FFmpeg is a separate program the editor runs as a subprocess, so its license covers the binary, not your application code. The build `ffmpeg-static` downloads is GPLv3 on Intel Macs, Windows and Linux. On Apple Silicon it is a build with nonfree parts that FFmpeg marks as not redistributable, so the Claude Desktop extension ships no FFmpeg at all. For LGPL-only or custom-build requirements (e.g. iOS App Store), set `MAKEMYCLIP_FFMPEG_PATH` to your own binary.

**How is this different from running FFmpeg directly?**
FFmpeg is one binary with a complex CLI; MakeMyClip Editor is 19 named tools with typed inputs, a session log, snapshot/undo, a browser UI, and an agent-callable API. You're still running FFmpeg under the hood — but with a catalog any LLM can call, input validation that prevents bad commands, and a log you can inspect or version-control.

**What's the relationship between this editor and the MakeMyClip.com website?**
[MakeMyClip.com](https://makemyclip.com) is the project's website. The editor is this repo: MIT-licensed, free, local, and limited to deterministic FFmpeg operations.

**How do I add my own editing tool?**
Add a file in `src/tools/<name>.ts` exporting a Zod input schema and a handler, register it in [`src/ui/tool-registry.ts`](src/ui/tool-registry.ts), and the tool becomes available in the CLI and the browser UI's tool picker. See [AGENTS.md](./AGENTS.md) for conventions.

</details>

---

## Questions people ask

Answers describe v0.8.0 (December 2026).

### How do I edit a video with Claude Code?

Install the MakeMyClip Editor skill with `npx skills add MakeMyClip/editor`, then ask Claude Code in plain words, for example "cut the pauses out of talk.mp4 and add captions." The skill runs the `clip` CLI through `npx`, edits a timeline document in a local workspace folder, and renders with FFmpeg on your machine. Every edit can be undone.

### Is there an iMovie or CapCut for Claude?

MakeMyClip Editor is built for that job: an open-source video editor that Claude drives through a Claude Code skill or an MCP server, with a browser timeline (`clip ui`) where you can watch and take over. It covers everyday edits (trim, join, transitions, titles, captions, silence removal) but isn't a full desktop editor; for finishing, it exports to Final Cut Pro, DaVinci Resolve or Premiere Pro.

### Is there an MCP server for video editing?

Yes. `npx -y --allow-scripts=ffmpeg-static @makemyclip/editor mcp` starts MakeMyClip Editor's local MCP server over stdio for Claude Desktop, Cursor, or any MCP client. Its tools show the timeline, edit it (add media, trim, split, remove silence, cut words, remove retakes, caption speech in a ready style, reframe to 9:16, set loudness, set a platform target, make shorts, transitions, J- and L-cuts, zoom presets, name tags, hook titles, end cards, starter recipes), list caption fonts, check the cuts, transcribe, undo, redo, and export to mp4, FCPXML or Premiere XML. Media stays in one workspace folder, and no API key is needed.

### How do I remove silence from a video automatically?

With MakeMyClip Editor, add the recording to a timeline and run `clip timeline silence <clipId>`, or ask Claude to "cut the pauses." It finds the quiet stretches with FFmpeg, keeps the speech as back-to-back clips, and lands as one undoable edit. `--sensitivity` (0–1) sets how much it cuts, and `--dry-run` lists what it would remove before changing anything.

### Can I edit a video by its transcript offline?

Yes. MakeMyClip Editor transcribes with whisper.cpp on your machine; install it and point `MAKEMYCLIP_WHISPER_MODEL` at a model file. `clip timeline transcribe <clipId>` returns each word with its time, `cut-words` removes a range of words, and `remove-retakes` cuts the earlier take of each phrase said twice. Nothing is uploaded. Whisper tends to leave out filler words like "um," so the transcript doesn't find them.

### Can Claude add captions or subtitles to a video?

Yes. After transcription, MakeMyClip Editor's `clip timeline captions` (or the UI's Captions button) puts captions timed to the words on a track above the video, and export burns them in. Captions come as short phrases or one word at a time, with your choice of size, color, position, and background. Cut, trim or move a clip later and its captions follow, without the words you cut. On a vertical canvas they sit above the bottom quarter, clear of the Shorts, Reels and TikTok buttons, and a line is never wider than fits at its font size. Non-Latin scripts use an installed font that has the glyphs. In the Premiere export, captions become `.srt` files. On Linux, the bundled FFmpeg can't draw text, so install FFmpeg too (`sudo apt install ffmpeg` on Debian or Ubuntu) and the editor draws text with that one.

### Can Claude add TikTok-style captions that highlight each word?

Yes. In MakeMyClip Editor, `clip timeline captions --style word-highlight` (or `caption_speech` with `style` from chat) captions the transcribed speech in white capitals, up to 3 words a line, and turns the spoken word yellow. `sentence-highlight` does the same in sentence case, a little larger, so most captions hold two words. `word-box` puts the spoken word on a purple box, `one-word` shows one big word at a time that pops in, `bold-yellow` sets outlined yellow words with no box, and `clean-box` sets calmer white subtitles on a dark box. Other flags override a style, such as `--color`, `--words`, `--outline` and `--uppercase`. The word highlight works in Latin, Greek, Cyrillic, Armenian, Georgian, Chinese, Japanese and Korean; other scripts get the whole line without the highlight. Past 300 highlighted words over one clip (about 2 minutes of speech), export draws that clip's captions whole and says so; `clip timeline split` on a long clip keeps the highlight. Highlights, pop-ins, outlines and shadows render in the mp4; the Final Cut Pro, Resolve and Premiere exports carry the words without them.

### Can I caption a video in my own font?

Yes. MakeMyClip Editor draws captions and text in any font family installed on your computer: `--font-family Montserrat --font-weight 900` on `clip timeline captions` or `clip timeline add-text` (`fontFamily` and `fontWeight` from chat). `clip fonts` lists four free fonts that suit captions (Montserrat, Noto Sans, Poppins and Anton), whether each is installed, and where to get it. The editor never downloads a font. Install a font's static files: variable fonts are skipped, since FFmpeg draws them at their default weight only. A family that isn't installed, or has no glyphs for the text, falls back to a system font, bold from weight 600 up, and the reply's warnings say so.

### Can Claude add punch-ins and zooms to a talking-head video?

Yes. MakeMyClip Editor's `clip timeline preset punch-in 3.1 6.0` (or the `apply_preset` verb from chat) cuts to a tighter frame for that stretch and back. `push-in` zooms in slowly, then cuts back to wide, and `pull-back` cuts in tight, then zooms out. Each cut moves into a pause the audio shows within 0.5 s, and the warnings name any cut that found none. `--scale` sets how tight, and `clip timeline presets` says when each fits. Each preset is one edit that `undo` reverses. The range must lie on one recording. Zooms render in the mp4; the Final Cut Pro, Resolve and Premiere export refuses them for now and names the fix.

### Can Claude add a name tag and an end card to a video?

Yes. MakeMyClip Editor's `clip timeline preset name-tag 0 2.5 --name "<name>" --role "<role>"` (or the `apply_preset` verb from chat) shows the name in white and the role in yellow, each on a dark box, just above the caption line, for that stretch. `clip timeline preset end-card <end> <end+3> --name "<name>" --handle "<@handle>" --cta "<call to action>"` adds a dark full-frame card after the picture, with the lines centered; `<end>` is where the picture ends (`durationSec` in `clip timeline show`). The card has no sound and makes the video longer. The name is required, and the agent takes every line from you instead of making one up. Lines use Montserrat where it's installed, else the system bold, or the font `--font-family` names. A line too wide is drawn smaller, and a line no installed font can draw is refused. Cards follow the picture through later cuts, but they are placed in pixels, so after a reframe, remove them and add them again. Each card is one edit that `undo` reverses.

### Can Claude put a hook title over the first seconds of a short?

Yes. MakeMyClip Editor's `clip timeline preset hook-title 0 3 --text "<your hook>"` (or the `apply_preset` verb from chat) shows the hook in big white capitals with a black outline at the top of the frame, below the top bar Shorts, Reels and TikTok draw there, for that stretch. `hook-card` shows it in yellow capitals on dark boxes, centered a little above the middle. The text wraps into up to three balanced lines, and a line break in it sets where a line ends; a hook too long for three lines is drawn smaller, and the warnings say so. The hook title sits at the top and the hook card above where a name tag goes when the frame has room for both, so a hook, a name tag and the captions can show at once; the warnings name other text a hook meets, such as one-word captions under a hook card. The text is required, and the agent takes it from you instead of writing one; the editor doesn't pick or score hooks. Lines use Montserrat where it's installed, else the system bold, or the font `--font-family` names. Like cards, hooks follow later cuts, but they are placed in pixels, so after a reframe, remove them and add them again. Each hook is one edit that `undo` reverses.

### Can Claude add captions, zooms and an end card in one step?

Yes. MakeMyClip Editor's starter recipes lay several presets as one edit. `clip timeline recipe talking-head --hook 0.3-2.9 --key 6.8-9.4 --tag 3.1-6.2 --end-card 3 --name "Alex Rivera"` (or the `apply_recipe` verb from chat) puts a slow push-in on the hook, a punch-in on the key line, bold yellow captions, a name tag and a 3 s end card on a transcribed video, and one `undo` takes it all back. `clip timeline presets` lists the recipes, and `clip timeline presets <recipe>` shows the steps and inputs for a specific recipe. Choose the timeline ranges and supply the card text and duration. The recipe replaces existing captions on the default caption track.

### Can it cut Shorts or Reels out of a podcast?

Yes. Transcribe the recording, then `clip timeline short best-1 <clipId> <fromWord> <toWord>` (or the `make_short` verb from chat) turns that range of words into a vertical short on a timeline of its own: 9:16, filling the frame, captioned, normalized to -14 LUFS, with the silence and retake cuts already made on the recording. Make as many as you like; the long cut stays untouched, and each short exports on its own. You or the agent pick the moments: nothing scores highlights for you, and nothing is uploaded.

### How do I make one video ready for TikTok, Reels, Shorts and YouTube?

Run MakeMyClip Editor's `clip timeline target <tiktok|reels|shorts|youtube>` (or the `set_target` verb from chat) once the cutting is done. It sets what that platform asks for in one edit that `undo` reverses:

- **TikTok, Reels and Shorts:** a 1080x1920 canvas, with a picture of another shape cropped to fill it; `--x` picks the part that shows.
- **YouTube:** 1920x1080 with blurred fill: a picture of another shape is shown whole over a blurred, darkened copy of itself instead of bars.
- **Frame rate:** the recorded one for YouTube and Shorts; Reels raises anything slower than 30 fps to 30 (29.97 counts as 30); TikTok's is left as it is. The rate stays as it is, with a warning, when a source's rate is unknown, the sources disagree, a clip would last about a frame or less at the lower rate, or export would drop a still image at it.
- **Loudness:** -14 LUFS for all four. No platform publishes a level, so this is the editor's own.

Clips with a fit or zoom of their own keep it. A clip with a moving zoom that takes its fit from the canvas stops `target youtube`, and the error gives the `framing` command that fixes it. Set the target before making captions, which are placed for the canvas they're made on. For a vertical and a YouTube version of one edit, export after `target tiktok`, then run `target youtube`, make the captions again and export again.

It warns when the video runs past what a platform takes: 60 minutes on TikTok, 3 minutes for a Short, 20 minutes on Reels and 12 hours on YouTube. It also warns past 3 minutes on Reels, which Instagram does not recommend to new audiences, and past 15 minutes on YouTube, which needs a verified account. `clip timeline targets youtube` lists each value with the platform page it comes from.

### Can Claude make J-cuts and L-cuts?

Yes. In MakeMyClip Editor, `clip timeline split-edit <clipId> L` (or the `split_edit` verb from chat), run on the clip after a cut, brings that clip's picture in while the outgoing voice finishes; `J` starts its sound under the outgoing picture instead. With transcripts, the picture cut is timed to the speech: an L-cut's picture comes in just before the outgoing clip's last phrase, and a J-cut's picture cuts at the first pause in the incoming speech. Without a transcript it uses 0.5 s and says so, and `--offset` or `--word` sets the timing yourself. Each is one edit that `undo` reverses, and `none` makes the cut straight again. Split edits render in the mp4; the Final Cut Pro, Resolve and Premiere export refuses them for now, and the browser UI doesn't show them yet.

### How do I turn a vertical phone video into a YouTube video without black bars?

Use blurred fill. MakeMyClip Editor's `clip timeline reframe 16:9 --fit blur` (or the `reframe` verb with `fit: blur` from chat) shows the whole phone video in the middle of a 16:9 frame, over a blurred, darkened copy of itself that fills the sides. It works the other way too: `clip timeline reframe 9:16 --fit blur` puts a landscape clip in a Short, Reel or TikTok without cropping it. `clip timeline framing <clipId> --fit blur` sets it on one clip, and `--scale`, `--x` and `--y` zoom and place the sharp picture over the blur. Check it with `clip timeline frame <sec>`. A moving zoom needs the picture to fill the frame, so a push-in or pull-back crops its own stretch. Blurred fill renders in the mp4; the Final Cut Pro, Resolve and Premiere export refuses it for now and names the fix.

### Can I finish an AI edit in DaVinci Resolve, Premiere Pro or Final Cut Pro?

Yes. MakeMyClip Editor's `clip timeline export cut.fcpxml` writes FCPXML 1.10 for Final Cut Pro, and `clip timeline export cut.xml` writes Final Cut Pro 7 XML for Premiere Pro and DaVinci Resolve. Both keep the cuts, gaps, fades, volume, and cross dissolves, and point at your original files by path. Anything the format can't hold (speed, color adjustments, chroma key, a reframe's fill, zoom or position) is refused with the fix to make. For Resolve, the [DaVinci Resolve guide](docs/integrations/davinci-resolve.md) shows how to import it.

### Does cutting a video into many clips lower its quality?

Not in MakeMyClip Editor 0.7.1 and later. `clip timeline export` joins the clips losslessly and encodes the picture (H.264) and the sound (AAC at 192 kbps) once, in its last step, so a recording cut into many clips looks and sounds like the same recording exported whole. Before 0.7.1, every join encoded everything joined so far again, which wore down the sound most in edits with many cuts. Each hard cut still fades the sound out and in over 8 ms so it can't click, and an export with many cuts needs more free temporary disk while it renders.

### How does MakeMyClip Editor compare to Descript?

Descript is a hosted, closed-source editor with its own AI agent, transcript editing, and paid plans. MakeMyClip Editor is MIT-licensed and local: your agent (Claude Code, Claude Desktop, or another MCP client) edits a timeline file on your machine with FFmpeg and whisper.cpp, and the cut exports to Final Cut Pro, Resolve, or Premiere. Descript offers a richer editing app, collaboration, and AI voice features.

### How does MakeMyClip Editor compare to auto-editor?

auto-editor is a mature open-source command-line tool that cuts silence or motion, edits by word with local transcription, and exports to Premiere, Resolve, and Final Cut Pro. MakeMyClip Editor covers the same talking-head cleanup but keeps the edit as a timeline document that an agent (via the skill or MCP) and a person (in the browser UI) share, with undo for every step and a check that flags cuts that may clip a word.

---

## When to use it

✅ **Great fit** for: cleaning up talking-head videos, tutorials, and podcasts (silence, retakes, captions) before finishing in Final Cut Pro, Resolve, or Premiere · assembling product demos, screen recordings, and social clips with an AI agent doing the labor · scripting repeatable video pipelines in CI · sharing version-controllable timeline JSON · editing offline.

❌ **Not the right tool** for: frame-accurate color grading (use DaVinci Resolve) · multi-track audio mixing with effects (use Reaper, Logic) · generative-AI video (use Runway, Pika) · long-form projects with hundreds of clips.

## Roadmap

- **Now (v0.8.0)** — a self-running demo (`clip demo`), captions, hooks and end cards that follow later cuts, faster exports of videos with many cuts, caption styles (word highlight, one-word pop-in, outlined, boxed) in any installed font, zoom presets (punch-in, push-in, pull-back), name tags, hook titles and end cards, J- and L-cuts, word and retake cuts at the pauses the audio shows, cuts that stay in sync over long edits, vertical shorts from a long recording, silence removal, local transcription, edit by transcript, retake removal, captions, 9:16 / 1:1 / 4:5 reframing, blurred fill instead of bars, loudness normalization, click-free cuts, export to Final Cut Pro / DaVinci Resolve / Premiere Pro, on top of the dark timeline editor (view / edit / preview / export), 19 tools, MCP server, and snapshot/undo
- **Next** — keeping the speaker in frame on a vertical short ([#98](https://github.com/MakeMyClip/editor/issues/98))
- **1.0** — frozen tool schemas, published Anthropic skill, docs site

The full milestone log lives in PR descriptions on [GitHub](https://github.com/MakeMyClip/editor/pulls?q=is%3Apr+label%3Aui).

## Acknowledgments

Built on the work of [FFmpeg](https://ffmpeg.org/), [whisper.cpp](https://github.com/ggml-org/whisper.cpp), the [Model Context Protocol](https://modelcontextprotocol.io/), [Anthropic Claude](https://www.anthropic.com/), [Zod](https://zod.dev/), [Hono](https://hono.dev/), [Vite](https://vite.dev/), and [React](https://react.dev/).

## Links

| | |
|---|---|
| **npm** | [`@makemyclip/editor`](https://www.npmjs.com/package/@makemyclip/editor) |
| **Skill page** | [skills.sh/makemyclip/editor/editor](https://skills.sh/makemyclip/editor/editor) |
| **GitHub** | [MakeMyClip/editor](https://github.com/MakeMyClip/editor) |
| **Website** | [makemyclip.com](https://makemyclip.com) |
| **For AI agents** | [llms.txt](./llms.txt) |
| **Issues** | [GitHub Issues](https://github.com/MakeMyClip/editor/issues) |

## License

[MIT](./LICENSE) for the editor source. FFmpeg is a separate program, run as a subprocess under its own license:

- **npm package, CLI, Claude Code skill:** when its install script is allowed to run, `ffmpeg-static` downloads an FFmpeg build from its GitHub releases when the package installs. The Intel macOS, Windows and Linux builds are GPLv3. The Apple Silicon build includes nonfree parts and isn't redistributable.
- **Claude Desktop extension (`.mcpb`):** includes no FFmpeg. It runs the one you install.

Set `MAKEMYCLIP_FFMPEG_PATH` to use an FFmpeg of your choice. Use it, fork it, ship it.
