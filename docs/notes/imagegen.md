# The image tool

A model writes a prompt, the operator's ComfyUI renders it, and the picture lands in the
project where the model can open it and look. One call is one attempt: the model looks at
what came back, changes the prompt, and calls again. Synapse orchestrates none of that —
there is no imagegen lease. The engine runs one step's tool calls in parallel; the tool's
queue gathers calls that arrive together into one batch under one local-model handoff.
Each card finishes as its own picture lands, and the model gets all the step's results
together. The local-server lease for the turn that asked is untouched.

**An imagegen batch moves the current local chat model out of the way.** Before a batch the
tool asks Glia for the model it has loaded, force-stops Glia's engine, and only then lets
ComfyUI run. When the batch ends — the pictures, an error, or a ComfyUI that never came up
— it asks ComfyUI to unload its image models unless Keep Warm is on, then force-restarts the
same Glia profile and waits until it answers. The replies carry the cost: the model, the
time out, the time back, and the total added to the batch. When a later local turn starts,
Synapse never inspects GPU counters or stops ComfyUI for it; if ComfyUI is running and
idle, it sends `/free` to ask it to unload its image models. Glia and its dynamic
allocation own the local model's memory, including when Keep Warm left an image model
resident.

## The round trip

**Any model may use it; the role decides who is told.** The tool is switched on in Settings,
and every model the Architect or Designer role can use is offered it — local or cloud, large
or small. A coder is never told the tool exists: the brief is where the roles are separated
(`src/plans.js`). The engine still registers the MCP server engine-wide, so this is the same
access boundary as before.

**What the card needs.** Glia is asked what it has loaded — `GET /v1/models`, counting both
`loaded` and `loading` rows (AGENTS.md, rule 2). If there is a model, the tool calls
`PUT /api/server/stop`, whatever Glia's `/api/health` says: a host that is generating or
loading is the card being taken, not a reason to wait. After the batch it calls
`POST /api/models/restart` with that profile's id and waits for it to answer. A cloud chat
model is not in Glia; when Glia has no loaded model there is no round trip at all. A Glia that
cannot be reached is the same — nothing to unload, the render goes ahead. If Glia's control API
rejects the stop, the batch is not started and the replies name the error. Nothing here estimates
VRAM, and the tool does not know which chat called it: it acts on whatever local model Glia
reports.

**The local queue is not released by this.** Synapse's local-server queue is the lease in
`src/local-lease.js`, held by a turn and released only by the engine's idle. Stopping and
starting Glia does not touch that lease: the turn waiting for the image keeps it, and a local
project queued behind it stays queued. The image tool never calls the lease.

**The GPU gets five seconds after an unloaded text model before image work starts (30 Dec).**
The operator saw the first render of a session take 170–260 seconds twice and suspected
ComfyUI was starting its workflow while the text model's VRAM was still being reclaimed.
A stop call returning is not proof the GPU driver has finished releasing that memory. After
an actual local-model unload, a batch now waits five seconds before starting or ensuring the
renderer and submitting its first workflow. A batch that unloaded no local model does not
wait, and the wait happens once per batch, not once per picture. The handoff line includes
it in the time the batch added. Whether it closes the 170–260 second gap is not measured yet.

Stopping Glia drops its context cache. After the model is loaded back the next chat turn
reads its prompt again — part of the real cost of an iteration, and not in the handoff line.

## The graph is the operator's

`data\comfy\synapse_imagegen_api.json` is their graph, not Synapse's: it names their
models, their sampler and their save node, so it lives with this machine's data and never
in the repository (rule 2). Synapse ships the machinery and the config path.

On 14 Dec the operator's Krea2 (Turbo) editor workflow was converted to API format as
`data\comfy\synapse_krea2_turbo_api.json`, and the live config points at it. It has the full
Krea2 int8 model, the style-switch prompt path, the Unload Properly stage, and the
`Lora Loader Stack (rgthree)` LORA node (four slots, cleared on every render). It also
carries the previous SeedVR2 cleanup stage (DiT attention `sageattn_2`, `cache_model` on,
VAE `cache_model` on, CPU offload, shorter-side resolution, max_resolution 2160), but since
14 Dec the stage is
**bypassed**: the save node and the output previews read the pre-SeedVR2 picture (node
`910:908`), so ComfyUI prunes it. The operator judged SeedVR2's output worse in this setup.
The nodes and settings stay in the file for an easy re-enable; the SeedVR2-on copy is
`synapse_krea2_turbo_api.before-seedvr2-off.json`. The old API graph remains as a fallback.
The imagegen edit workflow's SeedVR2 stage was bypassed on 17 Dec; on 21 Dec the operator
supplied a new Qwen Image Edit 2.1 export with the upscaler gone entirely. The old live file
was kept as `synapse_image_edit_api.before-qwen21-new.json`.

It must be **API format**. ComfyUI's `POST /prompt` accepts only that, and the workflow a
person saves from the editor is a different shape entirely — it has `nodes`, `links`,
subgraph definitions, `SetNode`/`GetNode` pairs and group bypassers. Pressing
`Workflow > Export (API)` is the whole conversion, and the tool refuses the editor file by
name rather than sending something that will fail obscurely.

**Moss V3 (21 Dec).** The operator supplied an API export for Moss V3. A copy of
the Krea2 Synapse graph, changed over to that model, sits at
`data\comfy\synapse_moss_v3_api.json`. That workflow is private to this PC: it has its
own `.gitignore` rule, is not tracked, and has never been in repository history.
Krea2 remains the configured create workflow:
`imagegen.workflow` points at `synapse_krea2_turbo_api.json`, and only an explicit model
argument selects Moss. The copy keeps Synapse's four-slot
`Lora Loader Stack (rgthree)`, size Int nodes, project `SaveImageKJ`, style-selector prompt
path, and the bypassed SeedVR2 nodes. Only the model path and its settings come from the
export: `Dirty-MossV3.safetensors` (moved by the operator on 26 Dec into
`F:\AI\ComfyUI\models\diffusion_models\ns`, so the loader now names
`ns\Dirty-MossV3.safetensors`), `qwen3.5_9b_int8_convrot.safetensors` through
the `moss_image` CLIP loader, `flux2-vae.safetensors`, AuraFlow shift 5, and 25 steps / CFG 2.5
/ `er_sde` / beta. The default `SaveImageKJ` prefix is renamed to `Moss_v3_`. The export's
dynamic size branches and `Power Lora Loader (rgthree)` are replaced by the Krea2 Synapse
machinery: fixed size Int nodes and the four-slot stack the image tool can fill. The template
defaults to 1152×1440 (with 1440×1152 available on request). Moss has its own sizing rule in
`src/imagegen.js`: any explicit request over 2024 pixels on either side is scaled down keeping
its shape, so 2024×2024 is the largest possible output, and the reply says it was scaled.
Krea2's own list is unchanged. No Moss render has been run yet. After the move, the
loader path was updated on 26 Dec; live ComfyUI listed and accepted it, and Synapse
built the graph with it. That check submitted no render.

`imagegen_create` takes an optional `model` argument (21 Dec). Omitting it, leaving it blank
or passing `krea2` uses the configured Krea2 workflow; passing `moss` in any case uses
`data\comfy\synapse_moss_v3_api.json` instead. Another name is refused before a
permission card or render rather than quietly rendering Krea2. The tool schema gives the
property only a string type and the `krea2` default — no description, enum, or hint about
other values — a refusal does not list the accepted names, and render replies, progress and
permission text do not name the model used. Models are not told the Moss selector;
only the operator supplies it. The edit tool has no `model` argument and keeps its own
workflow.

**Nothing has to be a placeholder.** The API has no field called "prompt": the prompt is the
string inside the conditioning node wired to the sampler's `positive` input, the seed is the
`seed` inside the node wired to `noise_seed`, and the size is the `width`/`height` of the node
wired to `latent_image`. The wire is the address, so the export can carry an empty prompt box
and a zero seed, and there is nothing to remember to reset before saving one. A template that
does carry `__PROMPT__` / `__NEG__` / `__SEED__` still fills — that is what the older export
did — but nothing depends on it.

**A prompt behind a switch or a style concatenation.** An editor workflow can route the
encoder's text through a switch (often `easy ifElse`) and a `StringConcatenate`, keeping the
user's words in a `PrimitiveStringMultiline` behind them. Synapse follows only the branch the
switch is set to and writes the one plain string node on that path. If there is more than one,
it refuses rather than guess — writing the style constant would silently replace the prompt.
The style and the other branch stay as the operator saved them.

**There is no negative parameter**, and neither image tool offers or mentions one. At CFG 1
the default for Qwen Image 2.1, ComfyUI sets `uncond = None` and never runs the unconditional
pass (`comfy/samplers.py`, `sampling_function`), so the template's negative widget never
reaches the sampler. The live edit template keeps the operator's authored text
`AI slop artifacts. Excessive detail.` as part of their workflow file, untouched. The empty
negative node costs one CLIP encode and nothing per step; it is left wired because the sampler
requires the input, not because it does anything. The create coach tells a model to describe
the empty scene instead of what to leave out.

## What Synapse does to the copy

- **Size, and the shape that follows.** Resolution is the single authority, and it is written
  into the template's own `EmptyLatentImage` — a number change, not a node added. A template
  that picks its shape through a chain of switches gets one `EmptyLatentImage` of ours
  instead, and the chain is *pruned*: ComfyUI runs only what the output needs, so those
  switches are never consulted. If the template has more than one sampler the tool refuses
  rather than guess which one the prompt belongs to.
- **How large, and how small.** Every side is a multiple of 16 — this model works in 16-pixel
  patches, and a size that is not one leaves a half patch at the edge. The bounds are **Krea
  2's own**, measured on 8 Dec once the renderer stopped dying when its vision was
  overloaded: an edge of **1024 to 2560**, and a total of **1024×1024 to 2048×2048** (1.05
  to 4.19 Mpx). Sides may reach 2560 while the total stays inside — 2560×1600 is 4.1 Mpx and
  fine. The floor is a *side*, not an area: a short edge below 1024 is what makes a picture
  mush, and a request that comes up keeps its shape (720×1080 becomes 1024×1552, not a
  square). An oversized request is scaled down keeping its shape. **The cap is on the
  picture as drawn, before any upscale** — a distinction that cost a model a turn on 8 Dec,
  when the tool's text left it unsure whether the megapixel figure was the input or the
  output. Both the tool's words and the reply's note say which side of the upscaler it is
  on. The reply also says which way the size moved, and why. With no size asked for, the
  template's own latent is put on the same grid.
- **A job prefix.** Every save node's `filename_prefix` becomes `Synapse/<project>_HH-MM-SS`
  — the project's folder name and the clock: `test_18-27-41_00001_.png`, and the project's
  own copy is `.project/art/test_18-27-41.png`. It was a base36 timestamp plus five random
  characters (`mxew3lkfdjq0x`) until 8 Dec, when a Q3 model copying that name put a
  zero-width space inside it and dropped a digit: a name nobody can retype costs turns, and
  a clock a person reads once is enough. Colons are illegal in a Windows file name, so the
  time is hyphenated. Seconds are unique because the renderer is one and the queue makes
  renders serial; if a picture from another day did carry the same name, the project copy
  takes `-2` rather than overwriting it. The `<project>` token is Synapse's — ComfyUI has no
  variable for one.
- **Warm only switches off a final cleanup.** The template's own cleanup nodes
  (`unload_all_models`, `offload_model`, `offload_cache`) may be switched off only when the
  picture they finished goes straight to an output (`SaveImage*`/`PreviewImage`, or through
  the optional key/join pair). A cleanup that feeds another active compute stage is the VRAM
  handover that makes room for that stage and always stays on. The edit graph's cleanup sits
  before an active SeedVR2 pass: disabling it alongside the Qwen models kept both sets
  resident, left about 50 MB of a 16 GB card free, and wedged one edit for over twenty minutes
  at 100% GPU (17 Dec). So the create graph, whose save reads before its pruned SeedVR2
  stage, still keeps its model warm between batch jobs. With SeedVR2 active the edit graph
  cleans between its base and upscaler on every job, including the earlier ones in a batch;
  once that stage is bypassed (17 Dec), warm keeps the edit model resident again; the live
  reference-aligned export below reads the decoded picture through its output scale, so the
  cleanup pair is pruned entirely.
- **The picture's tail: base → [upscale] → [key] → the nodes that consume it.** The editor's
  Fast Groups Bypasser has no API form: an export taken while a group is bypassed drops those
  nodes and reconnects the link through them, so a template that carries a stage carries it
  permanently. Synapse decides per render by pointing the save and the preview at the stage it
  wants; a stage nobody points at is never executed. That is why the bypasser needs no switch
  and an upscale needs no node added: the upscaler is in the file, and both the preview
  and the save move together.
- **Upscale — off for now.** The flag was disabled on 8 Dec: with Krea 2's own range restored,
  natural resolution is high enough, and the operator wanted to test the new sizes before an
  x2 pass doubled them. The stage stays in the workflow and is simply never pointed at, which
  is how ComfyUI prunes it; the tool no longer offers the argument. When it comes back, it is
  `upscale: true`, and the factor is the model's — the export's `RealESRGAN_x2plus` doubles.
  The reply reports the size the file actually came out at, from the PNG header, never the
  request; a template with no upscaler refuses the flag by name instead of rendering smaller.
- **LORAs.** The Synapse workflow uses `Lora Loader Stack (rgthree)` in the model path
  (node `911` in `data\comfy\synapse_krea2_turbo_api.json`): four fixed slots, `lora_01` to
  `lora_04` naming a file or `None`, with `strength_01` to `strength_04` (-10 to 10). The
  image tool's `loras` argument is a list of `name:strength` strings. Before writing it,
  Synapse clears all four slots to `None` and strength 1 in the copy, so no LORA is the
  default and a row saved in the template is never inherited. Only the first four entries
  are used (the tool description says limit: 4). The tool does not check that a file exists;
  ComfyUI validates the value against its LoRA list when the prompt is submitted and rejects
  an unknown name with `Value not in list`. `None` or strength 0 skips a slot.
  The tool never strips or shortens the name: `NS\Krea2\name.safetensors:0.8` arrives with its
  folder and extension intact. The model must send the exact entry as shown in the guide; on
  15 Dec a model sent three bare stems (`kera2_Unlocked_V4`, no folder or extension) and
  ComfyUI refused the graph with `Value not in list` for each. Its error names the received
  value and the list length, not the available names.
  Since 21 Dec the edit workflow carries the same `Lora Loader Stack (rgthree)` (node `1214`),
  and `imagegen_edit` accepts the same optional `loras` list. Both tools clear all four slots on
  every call and write only what the model explicitly passed.

## Editing a picture

An edit is a second workflow (`imagegen.editWorkflow`, default
`data\comfy\synapse_image_edit_api.json`) and a second tool, `imagegen_edit`. The graph is
the operator's, in the same API format; the reference images are the interface.

**The current export (21 Dec; native-size fix 22 Dec).** `data\comfy\synapse_image_edit_api.json` is the operator's
new `Qwen Image Edit 2.1 Synapse` export. It has no SeedVR2 nodes and ends in a plain
`SaveImage`, so the tool moves the file from ComfyUI's `output\Synapse\<job>...` into the
project. The `Lora Loader Stack (rgthree)` node `1214` is cleared before every edit, then the
model's optional `loras` entries fill its four slots exactly as on `imagegen_create`.

The expanded `ComfySwitchNode` `459:1197` ("Custom Image Resolution") is the
`Use Custom Image Resolution` switch from the editor's `Image Edit (Qwen Image 2.1)` node:

- `switch: false` (the template's default) takes `on_false` from the text encoder's output 2.
  On its own that branch does **not** keep the input's own resolution: the export passes the
  reference through an `ImageResizeKJv2` set to 1200×1200, then links the encoder's pixel
  budget (`TextEncodeQwenImage21.resolution`, normally 0) to the resized picture's height
  through Crystools' `Get resolution` output 1. On 22 Dec four Adamant blueprint edits came
  in at 2160×1216 with no `width`/`height` and all four came back 896×512. The chain is
  2160×1216 → 1200×676 at the fixed 1200×1200 fit, then the encoder treats height 676 as a
  square pixel budget and computes 896×512, preserving shape in 32-pixel steps. That is the
  latent the sampler draws at, not a preview scale.
- With no `width`/`height`, Synapse now reads the baseline's header and, for this Qwen 2.1
  workflow, preserves those exact pixels when building the copy: it resets every reference
  chain's `ImageResizeKJv2` to `width: 0, height: 0` (keep its own size), sets the encoder's
  `resolution` to `0` (its own-size mode), flips the switch to `true`, and writes the
  baseline dimensions into the Output Width/Height Int nodes. Extra references copy that
  same chain. The operator's template file is not edited.
- Passing both `width` and `height` still sets `switch: true` and writes the two Int nodes
  (`1188:1181`, `1188:1180`) as given — there is no preset list and no snapping. The custom
  output is bounded at **2560 pixels on either side and 4,194,304 pixels (about 4.2 Mpx) in
  total**, chosen for Qwen Image Edit 2.1 on the 16 GB card. A larger request fails the tool
  call before upload, permission or rendering, says what the cap is, and asks for a smaller
  resolution. Giving only one of width/height is refused too. A custom-size call keeps the
  template's 1200×1200 reference fit and its linked encoder budget.

Every reference still copies the template's `ImageResizeKJv2` chain: custom-size calls keep
its 1200×1200 cap, while an unspecified-size call resets it to `0×0` so every reference keeps
its own pixels. The old reference-canvas and output-scale notes below describe the 17 Dec
export and are superseded by this one.

**Say what changes, not what stays (11 Dec, from the operator's own test).** A model listed the
chair, the table and the walls — everything it wanted kept — and the render was no better for
it: anything unnamed is kept as the baseline has it. The one exception is **style and light**,
because an object taken from another picture arrives with its own: without "the pendant from
`<image2>`, lit by `<image1>`'s light and in its palette" the edit looks stitched in. Both the
tool text and the brief say this now.
**The images are numbered in angle brackets, and those tokens are the contract.** Path one is
the baseline — the picture that changes. Every path after it is a reference the prompt names
`<image2>`, `<image3>`, one per file in the order they were passed; `<image1>` is the
baseline. The encoder reads those tokens and splices that picture into the sequence, so a
prompt that writes "the pilot" instead of "the pilot from `<image2>`" is asking the renderer
to invent one. Proved on 10 Dec: a cover with `<image1>` as the frame and a portrait as
`<image2>` came back as the frame with the portrait's pilot standing in it — the letters
"image 2" in prose would not have done that. The tool's own text teaches the tokens; the
card's row names the prompt, and its body names the baseline and the references.

**Up to five pictures: the baseline and four references.** The encoder offers more and the
node's own note says ten, but every reference is latched into the text encoder beside the 7B
cleanup pass, and the operator's card has 16 GB. Five is the start, not the ceiling.

**One group is wired; the rest are ours to add.** The editor's Fast Groups Bypasser has no
API form, so an export taken with the other groups switched off carries only image 1.
Synapse walks that one back to its `LoadImage` — through the resize the operator put in front
of it — and copies that chain per extra reference, so image 3 is treated exactly like image
1. That chain caps what a reference costs: the resize is what keeps a 12 MP phone photo from
arriving at full size. A reference input nobody gave is deleted rather than left pointing at
a stale picture.

**The size left the graph twice on the 17 Dec export (superseded 21 Dec).** The latent hung off a
`ComfySwitchNode` (`switch: true` is "use the size we were given"), and SeedVR2's
`resolution` reads the same two `Int` nodes through an `IfElse` that picks the shorter
side — the operator's own logic, and correct. So the size is written on those Ints rather
than on the latent: one number, read by both. A size nobody asked for keeps the template's.

**An edge of 1800 comes back 1792: the edit pipeline floors to 16 (measured 10–11 Dec).** Four
edits that asked for 1440×1800 came back 1440×1792, and two that asked for 1800×1440 came back
1792×1440 — in both directions, always the 1800 edge. 1440×2160 came back exact. So the rule
is real and applies to this workflow; what is **wrong** is the explanation this note carried
first: SeedVR2's own resize (`src/data/image/transforms/side_resize.py`) sets the shortest
edge to `resolution`, scales the other side by plain aspect arithmetic and clamps the long edge
at `max_resolution` — there is no multiple rule in it. The floor is upstream (the latent or the
edit model's VAE). Since the pixels are thrown away either way, `snapToGrid` puts the request
on the 16-pixel grid *before* the graph is built and the reply says what moved, so the request
and the file agree.

**With no size, the 17 Dec edit followed the baseline's own shape (superseded 21 Dec).** A model that described a
wide landscape and passed no width or height got the template's portrait default — 1440×2160 —
and then complained the picture was the wrong way round. `imageSize` reads the first file's
PNG, JPEG or WebP header and the edit is fitted to the baseline's own aspect, then snapped to
the grid. Three of the six edits in that test passed no size at all, which is what made the
trap worth removing instead of documenting.

**Two inputs called `resolution`, and they mean different things.** The text encoder's
`resolution` is a **pixel budget** per reference (0 = keep each at its own size, rounded to
32). SeedVR2's `resolution` is the **shortest edge** of the picture. Reading one as the other
is how the longer side got fed to the upscaler on 10 Dec — the same word, two quantities.

**What an edit costs (10 Dec, measured here).** Five references at 2160×1216: 194 s and
8.1 GB of 16 GB at the peak, with a 35B model still resident — no eviction, no out-of-memory.
Two references at 1440×1800: 246 s. A creation render measured 100–143 s; the difference is
the encoder's pass over the references, not the cleanup.

**The prompt is one link past the sampler.** The encoder's `prompt` input is wired to a
`PrimitiveStringMultiline`, so writing the encoder's own input would replace the wire with
prose and lock the node out of the editor. The text is written on the node the link points
at. The seed is a `KSampler`'s `seed` here, not `noise_seed`: same answer, different field.

**A reference has to be uploaded, and the copy goes afterwards.** `LoadImage` reads only
from ComfyUI's own `input` folder, so each image is posted to `/upload/image` in a
`synapse-<job>` subfolder and the name that comes back is what the node is given. That
subfolder is deleted when the attempt ends, success or failure.

**Finding that folder is the one thing the config does not say (10 Dec).** No route answers
it, so it is guessed from what is configured — `input` beside `output`, then `ComfyUI\input`
under the portable home, then `input` under it — and only a folder that exists is believed.
The first guess was wrong on this machine: the portable install keeps `input` and `output`
two levels apart (`portable\ComfyUI\input` beside `portable\ComfyUI\output`), so the upload
landed and the cleanup looked in a folder that is not there. It was caught because a live
edit left `synapse-<job>` behind; `imagegen.input` overrides the guess.

**The save node is told the project itself, so nothing is ever written to `output\` (10 Dec).**
`SaveImageKJ` takes an absolute `output_folder` and creates it, so the tool points the save
node at `<project>\.project\art` and gives it the attempt's own name; ComfyUI writes the
picture where the model reads it, and no file is copied or moved afterwards. The counter the
node appends (`<job>_00001_.png`) is renamed away inside that folder, so the name a model
sees is still `<project>_HH-MM-SS.png`. The model is only ever handed a path inside the
project, and Synapse never browses `output\` for anything.

**The fallback is a plain `SaveImage`.** A template whose save node has no `output_folder`
input cannot be told a folder, so the older path stands: the prefix names a subfolder of
`output`, the tool finds the newest file by that name, and moves it in — a rename on one
drive, a copy and a delete across two. That is the only case in which Synapse reads
`output\` at all.

## Boolean arguments from local models (14 Dec)

A local model can write a JSON boolean as the text `"True"`/`"False"` in a tool call. With
the schema saying `boolean`, the harness rejects the call before the imagegen server runs
(`Expected boolean`). The turn that showed it here was served by
`Qwen4-35b-Swift-Q5-Uncensored-128k`; a direct request to Glia, with no Synapse or engine in
the path, returned a boolean tool parameter as the string `"True"` even when asked for a
JSON boolean. The same failure is [anomalyco/opencode#70561](https://github.com/anomalyco/opencode/issues/70561),
where the triager could not find a conversion in the tool path and suspected the
provider/model.

The tool therefore advertises `transparent` as either a JSON boolean or one of the strings
`true`/`false`/`True`/`False` (`src/imagegen/args.js`), and converts it before the render.
A JSON boolean is unchanged; an unrecognized string (for example `"on"`) is a clear tool
error, not a silent false. `loras` is not a boolean: it is a list of `name:strength`
strings. This is a compatibility shim for the model's serialization, not a change to what
transparency means. Other MCP tools that declare booleans have the same exposure if the
same model call reaches them.

## A batch of renders at a time (15 Dec)

The engine runs one step's tool calls in parallel, so a model that asks for three versions
of a picture sends three calls at once. The MCP server's queue (`src/imagegen/queue.js`)
gathers calls that arrive together for a short quiet window (500 ms, capped at 2 s) and
runs them as one batch. Calls that arrive while a batch is running wait for the next batch.

A batch costs one permission card, one unload and one reload of the chat model, and one
wait for a cold renderer. Earlier jobs in the batch ask to keep the renderer warm, but a
cleanup that guards a second active stage stays on (see Warm above), so an edit batch with
SeedVR2 active reloads the model for each picture while keeping the single chat-model
handoff. Each call answers as its own render finishes, so its card turns green with its own
render time while the rest of the batch keeps rendering; the shared handoff is noted on
the final answer. The engine waits for every call in the step before it runs the model
again, so the model still gets all the results together. The brief and both image tools
tell models to queue up to three calls in one step for this reason; the card names the
batch's count. A call that arrives after the batch has formed is a call in the next batch.

A failed render inside a batch is that call's error, not the batch's: the other results
still come back. A timed-out render is cancelled; if ComfyUI refuses to release it, the
renderer is terminated and restarted before the next job. A denied permission or a failed
handoff is the whole batch's answer, and the next batch starts clean.

**One permission per turn.** The first allowed render covers the rest of that turn: a batch
of three is one card, one answer, three renders. The grant is cleared when the engine says
the turn is over (`onEngineEvent` → `turnOver`; the session's directory is remembered from
the pages that ask for it), and a turn nobody can place clears every grant, which is the safe
direction. A project's Always Allow outlives the turn — the marker in `.project` — so the
next turn asks only where that grant was never given.

## Finding the file

`SaveImageKJ` writes its picture and reports **nothing** to `/history` — the completed
run lists only the preview node's temp file. So the file is found by the name we gave it:
scan `<output>/<prefix folder>` for `<project>_HH-MM-SS*` and take the newest. A save node that
does report (`SaveImage` and friends) would be simpler, and the tool works with either.

## Measured on this machine

These are the old co-resident measurements. The current setup unloads the chat model before
each batch; its numbers are under "The full Krea2 round trip" below.

Nine steps, cfg 1, 1080×720, Krea2 as `Q3_K_M` GGUF with the text encoder on the cpu.
The numbers below are from the old 720×1080 default; renders now start at 1024×1024 and may
go to 4.2 Mpx, which the renderer handles by working slower rather than failing (8 Dec).

| | cold (renderer unloaded) | warm (kept resident) |
|---|---|---|
| one render | ~34 s | ~25 s |
| card at peak, 9B image model also loaded | 13.8 GB of 16.4 | 13.7 GB |

So a warm attempt is ~25 s of rendering, and roughly 2.6 GB of the card is free at peak.
At that size an iteration — render, look, rewrite — is about half a minute, which is what
makes a loop of a few attempts per picture practical.

## Squeezing a render (10 Dec)

The render at the ceiling is 1440×2160: nine steps of Krea2 as a `Q3_K_M` GGUF, then the
SeedVR2 pass. Three settings in the workflow were costing more than the drawing:

| what | where it was | what it cost |
|---|---|---|
| the text encoder on the cpu | `CLIPLoader.device` was `cpu` | 13.7 s for the two encodes; 0.9 s on the card |
| the SeedVR2 DiT read from disk on every render | `SeedVR2LoadDiTModel.cache_model` off | 6 s warm, 18 s with a cold file cache |
| the renderer dropped after every render | `keepWarm` off | the 16 s GGUF read and the DiT read again |

One prompt, one seed, 1440×2160, with the 35B imagegen model loaded and holding its context
(9.9 GB of the card):

| | whole call | sampling | SeedVR2 |
|---|---|---|---|
| as it was | 81.5 s | 48.3 s | 16.8 s |
| text encoder on the card | 67.0 s | 48.9 s | 13.4 s |
| …and the DiT cached | 66.9 s | 49.2 s | 13.2 s |
| through the tool, submit to file in the project | 62.3 s | | |

With the model unloaded the same graph measured 84.3 s before and 66.8 s after, and the
second run with everything cached 64.7 s. The per-node split comes from ComfyUI's own log,
which prints `⚡ Total execution` and a table of phases for every prompt
(`ComfyUI\user\comfyui.log`), so any of these can be re-read there afterwards.

The text encoder is the one that matters, and it is the one nobody looks at: `device: "cpu"`
on the `CLIPLoader` is a widget the editor sets and never shows. The same two encodes take
0.9 s on the card instead of 13.7 s. The picture changes — the cpu and the card round fp16
differently, so one seed draws a different picture — but not its quality: side by side at
1:1 the skin, the beard and the knit carry the same detail, and every render already has a
fresh seed, so nothing an operator recognises is lost.

`cache_model` needs somewhere to keep the model and says so: with `offload_device: "none"`
it throws `Model caching (cache_model=True) requires offload_device to be set`. Set to
`cpu`, the 7.9 GB DiT waits in system memory and the next render reads nothing — for
7.9 GB of RAM held between renders.

**What is left is the sampling: 48–49 s of the 67, and it is not the workflow's to give.**
Nine steps at 5.2 s each, because `--reserve-vram 8` in the launch arguments leaves the
sampler 4.6 GB of a 5.7 GB model: 1090 MB stays on the cpu and crosses the bus for every
step (`loaded partially; 4642.60 MB usable, 4588.07 MB loaded, 1097.76 MB offloaded`).
Lowering the reservation would speed those steps up and take the room the 35B model needs.
That trade is the operator's, and it is one restart of ComfyUI away.

Two traps for the next session:

- **The first render after a model load can stall.** Loaded into an idle card the 35B model
  holds 9.9 GB, and the old graph's render then reported no step for ten minutes (interrupted
  at 654 s). With the text encoder on the card the same state finished in 81.5 s: the render
  asks for 5 GB, the driver moves the model aside, and everything after that fits. One
  observation each way — treat the first render after a model load as the expensive one.
- **`keepWarm` is a RAM trade, not a free win.** It holds the GGUF, the text encoder and the
  cached DiT — about 18 GB — for the next render. It is worth it when the file cache is cold,
  which is where the 105–120 s came from (16 s and 18.35 s of reads in one log); it is not
  worth it beside a large model on a full machine.
- **All three live in the workflow file, not in Synapse.** A fresh export from the editor puts
  them back as the editor had them, so the operator's own copy needs the same three widgets
  (`CLIPLoader.device = default`, DiT `offload_device = cpu` and `cache_model = on`, VAE
  `cache_model = on`) or the next export silently costs 13 s a render again.

## The full Krea2 round trip (14 Dec)

The full Krea2 model (`krea2_turbo_int8_convrot.safetensors`, int8) in the operator's
workflow, 2160×1440, nine steps, no SeedVR2 stage in that test, with Glia's Qwen4 unloaded
before the render and loaded back after it:

| | measured |
|---|---|
| render, submit to file in the project | 74.0–75.4 s |
| Glia unloaded | 0.7–1.4 s |
| Glia loaded back | 17.7–18.2 s |

The render also writes the current model's handoff into the tool reply, so an iteration's
overhead is not hidden in the chat's prefill after the reload. The SeedVR2 stage was enabled
after this measurement; its settings are the ones the 10 Dec squeezing section measured
(cached DiT and VAE, SageAttention), now with the freed system RAM and no chat model beside
it. A second call at the same 2160×1440, with SeedVR2 in the graph and Glia's model
unloaded first:

| | measured |
|---|---|
| the whole call | 93.2 s |
| SeedVR2 execution | 19.1 s |
| SeedVR2 peak | 9.74 GB VRAM, 10.70 GB RAM |
| free VRAM after the render | 14.7 GB of 16 GB |
| Glia loaded back | 22.8 s |

On 14 Dec the operator judged SeedVR2's output worse for this setup, and the live graph is
back to the pre-SeedVR2 picture; the nodes stay in the file, bypassed. The first table is the
base-only path; the second is when the stage ran.

## The full Qwen edit graph and the stuck-render limit (17 Dec)

The edit workflow was still using the smaller quantized GGUF chosen when the chat model and
image model shared the card. With the chat model unloaded first and ComfyUI owning the GPU
for the batch, the live fallback `data\comfy\synapse_image_edit_api.json` now uses the full
Qwen Image 2.1 int8 model, `i2i\qwen_image_2.1_int8_convrot.safetensors`, through the
standard `UNETLoader`, matching the full-model shape of the Krea2 create graph. The
Qwen3-VL 8B int8 text encoder, BF16 VAE and seven-step sampler settings remain the
template's. The original file is kept as
`synapse_image_edit_api.before-full-int8.json`. The graph still carries its VRAM handover
*before* the SeedVR2 stage; if that stage is active it is never warmed away.

The live `imagegen.args` now carries `--reserve-vram 2` beside the full-card startup flags.
That is one ComfyUI process for both workflows: Windows gets 2 GB of the 16 GB card left
unreserved (it uses about 1.7 GB idle), while the models still fit. Measured on this machine
with that reserve and the restored renderer: a 1440×1440 edit on a neutral test card
completed in **88.7 s** from submission to file (89.8 s through `renderImage` including
upload/cleanup); SeedVR2 reported a **9.14 GB VRAM peak** and finished its single Euler step
in 2.73 s. The live launcher shows `--reserve-vram 2` in its own command line after restart.

**The edit upscale is disabled too (17 Dec).** The operator judged the SeedVR2 output
unnecessary now that both workflows use the better full models. The edit export's save
(`1128`) and preview (`1127`) now read the pre-upscale picture from the VRAM handover
(`1165:1148`), so ComfyUI prunes SeedVR2. Its nodes stay in the file and the prior
full-int8 copy is `synapse_image_edit_api.before-seedvr2-off.json`. The live smoke after
this change completed a 1440×1440 edit in **66.59 s** on ComfyUI's own clock (67.7 s through
`renderImage` including upload and cleanup), 22 seconds faster than the upscaled run, and
the image came back 1440×1440. Because the cleanup now feeds the save directly, warm edit
batches keep the Qwen model resident between jobs instead of reloading it per picture. Later
the same day the edit was re-aligned to the operator's reference canvas and its output scale
(below); that live export reads the decoded picture directly, so the cleanup pair is inactive.

**The first full-model edit batch was overexposed by the old Turbo sampler settings.**
The three edits at 14:50–14:52 came back chalk-white: 22.8%, 49.4% and 81.4% of pixels had
luma at least 245, against 0.2% in the input and a mean luma of 228–249 against 148.5.
The saved graphs showed why: `459:458 KSampler` still carried **steps 7, CFG 1.1** from the
old `qwen-image-2.1-turbo-Q6_K.gguf`. The installed replacement is the **base**
`qwen_image_2.1_int8_convrot.safetensors`, not Turbo. Comfy-Org's Qwen-Image-2.1 base
templates use **25 steps, CFG 1, euler, simple**; the full-frame watercolour repaint needs
the full step count. Comfy's guide notes that raising CFG over-sharpens edges and shifts
exposure over-bright or over-dim, while localized edits can take fewer steps but a rewrite
of the whole frame cannot.

That correction changed the live edit sampler to **steps 25, CFG 1.0**, with euler/simple
unchanged (backup `synapse_image_edit_api.before-base-sampling-settings.json`). Replaying the third
prompt with the same seed and the same 2160×1216 input completed in **149.27 s** on
ComfyUI's clock (150.2 s through `renderImage`), inside the live 300 s limit. Its 4.87 MB
PNG retained the sepia linework and warm washes: mean luma 215.0, pixels at or above 245
fell to **6.4%**, and luma variation rose from 23.1 to 28.4. It remains a light watercolour
because that prompt explicitly asked for white gouache highlights, warm gentle light and
rosy pink; the first two prompts asked for white paper showing through, airy pastels and a
loose, bright wash, so expect those looks to stay lighter than the source too. The failed
14:50–14:52 files were left untouched as history.

**Still pale at 15:05:37: the operator's proven reference workflow settled it (17 Dec).**
The retry at 15:05:37 had the corrected 25 steps and CFG 1 but came back even more clipped:
mean luma 229.2, 24.7% of pixels at or above 245. The operator supplied
`F:\AI\ComfyUI\workflows\I2I\Qwen Image Edit 2.1.json`. Its executed API graph is embedded in
the known-good `F:\AI\ComfyUI\output\qwen_image_edit_00022_.png`; it uses the same full Qwen
Image 2.1 int8 models, VAE, `--force-fp16` process and 25-step Euler/simple sampler. The
differences from our custom export were the canvas and tone: the reference keeps the edit on
the model's own reference-fit canvas (first reference fitted inside 1200×1200 preserving
aspect) through the text encoder's latent and custom-size switch **off**. Synapse had been
sampling the full requested 2160×1216 directly on an empty latent with the switch on.

Probes on this machine, same source and models:

| graph | prompt | mean luma | pixels ≥245 | variation (std) | time |
|---|---|---:|---:|---:|---:|
| deployed direct 2160×1216, CFG 1 | first requested watercolour | 229.2 | 24.7% | 21.6 | 122.7 s |
| reference native 1200×672, CFG 1 | same first prompt | 225.0 | 19.3% | 25.6 | 37.7 s |
| reference native, CFG 2 + gentle negative | same first prompt | 211.0 | 12.9% | 35.0 | 66–75 s |
| reference native, CFG 1 | neutral "change sofa cushions to forest green" | 140.8 | 0.2% | 38.6 | 35.1 s |
| reference native, CFG 2 + gentle negative | same neutral edit | 137.8 | 0.2% | 38.7 | 68.7 s |

The neutral control preserves the source's exposure (base mean 148.5, clipped 0.2%): the model,
VAE, sampler path and `--force-fp16` are sound. The watercolour prompts literally ask for
**visible white paper, airy pastel pink, loose bright washes and white gouache highlights**,
so a high-key result is what they request. Adding more positive "do not overexpose" words made
it paler (mean 229.3, 33.4% clipped).

An experiment raised CFG to 2 with an anti-washout negative for the watercolour prompt: the
probe fell from mean 225.0 / 19.3% clipped to 211.0 / 12.9% with more variation, and a
neutral control stayed close (137.8 versus 140.8). The operator rejected that as overfitting
the whole workflow to one image edit; the experiment is **not live**. Higher CFG doubles the
sampling pass (about 66–75 s versus 35–38 s on the native canvas), and a harsher negative
containing "pure white background" over-darkened the neutral edit to 108. The live sampler
is back to the reference's own **steps 25, CFG 1, Euler, simple**, and the live default
negative is the operator's `AI slop artifacts. Excessive detail.` The overfit state is kept
only as `synapse_image_edit_api.before-negative-revert.json`. For source-like shadows, the
prompt itself must ask for rich muted washes and warm shadows rather than white paper, airy,
bright or pastel; the renderer does not override the style words.

The live fallback remains structurally aligned with the reference: switch false follows the
encoder latent at the aspect-preserving reference canvas. The decoded edit passes through one
`ImageScale` (Lanczos) to the project's requested final size; `buildEditGraph` recognises
that decoded-output resize and writes the requested final size there instead of forcing the
model's latent to paint at 2160 wide. The previous template is
`synapse_image_edit_api.before-reference-pipeline.json`. SeedVR2 stays bypassed; the cleanup
pair is pruned.

Live replay after the revert of the first watercolour prompt and seed produced the requested
2160×1216 in **37.8 s** through `renderImage` (direct full-size was 122.7 s). Mean luma was
**222.9**, pixels at or above 245 were **18.6%**, and variation was **25.8** — lighter than
the CFG-2 experiment by design, because the prompt asked for a light pastel watercolour and
the sampler follows it faithfully. The failed project images were left untouched.

**A timed-out render is declared stuck, not merely unanswered.** `timeoutSec` (the live
config is 300 s) is a hard per-render deadline. At the deadline `renderImage` calls
`cancelComfyJob`: `POST /interrupt` with that prompt id, `POST /queue` delete, then polls
`/queue` for the id to leave the queue. Whether ComfyUI accepts the cancel or refuses it,
the timed-out result carries `needsRestart`: a render that ran past the hard limit leaves a
GPU kernel or its memory unhealthy. `runImageBatch` calls `recoverRenderer` (`restartComfy`),
which stops the renderer by its configured folder and starts a fresh launcher with the same
args, waits for it to answer, then runs the next job on the clean process. The failed call
returns the timeout sentence plus “The renderer was terminated and a fresh one started.” to
the model and the operator. The host model is still unloaded once before the batch and
loaded back once after it.

**A silent renderer is recovered too (24 Dec).** Two missed `/history` polls — each a 15 s
timeout — previously returned `rendererDown`, cancelled the rest of the batch and left the
hung `python.exe` holding 16 GB of VRAM. The only recovery was for a timed-out job that
still answered its queue. Now an unexpected mid-render loss carries `needsRestart` as well:
the batch kills the install's hung Python through `stopComfy`, launches a fresh ComfyUI and
returns the error to the model. Before restarting it refreshes the RAM+VRAM lease with the
server's `/api/resources/renew`; the operator's **Stop** revokes that token, so an explicit
Stop is still reported as stopped and is never auto-restarted. An operator stop is recorded
by the MCP's `answer.refreshLease`, not left for the next one-minute heartbeat to notice.

**The 24 Dec imagegen_edit crash was a 33.5 MP latent.** The edit input
`.project/Game Manual/Weapon Cards/art/card-back-tile.jpg` was 5760×5824. With no width and
height asked for, the Qwen 2.1 own-size path reset `ImageResizeKJv2` to 0×0 and wrote the
baseline's exact pixels into the custom latent. ComfyUI accepted a 5760×5824 graph, pinned
the RTX 4080 Super at 100% and 15.9 GB, then stopped answering `/history`; the tool
correctly reported `rendererDown` but the old batch logic did not restart it. The operator
stopped the session and Synapse's Stop endpoint killed the stuck Python; VRAM returned to
the idle 456 MiB. Now `fitEditSize` caps any baseline or extra reference to the existing
edit envelope — 2560 px per side and 4,194,304 px total — scaling 5760×5824 to
**2032×2056** (multiples of 8). The same dimensions are written both to that reference's
`ImageResizeKJv2` and to the latent size; the encoder stays in own-size mode after the
resized picture. A picture inside the envelope keeps its exact pixels. The tool result says
the input was resized so the model can spot the change. A template with no resize node in
the chain refuses an oversized reference before touching the GPU.

**The image MCP wrote `undefined` after every answer.** `tools/call` called `send(result(...))`
although `result()` already writes the JSON-RPC line, so each response was followed by the
literal text `undefined`. OpenCode logged `Invalid MCP stdio message ... Unexpected identifier
"undefined"` after every imagegen call for hours (24 Dec) and sometimes opened a second MCP
connection. It now returns `result(...)` directly. This was not a second ComfyUI: only the
one renderer Python was running; the noise was on the imagegen MCP stdout stream.

## Not measured here yet

- **The x2 upscale at the ceiling — parked.** The flags are off in both live workflows (see above), so nothing has
  measured what an upscale costs at the new ceiling: 2048×2048 drawn, 4096×4096 after the
  upscaler, about 16.8 Mpx of PNG.
  The stage itself is built to survive: `ImageUpscaleWithModel` tiles at 512 with 32 px
  overlap and halves the tile on OOM down to 128. The unload pair now sits *before* it, so
  the unet is released first — that order is the operator's, and it is what makes it fit.
- **The LORAs.** The workflow's `Lora Loader Stack` has four slots, cleared and filled per
  call by the image tool. Whether the card holds selected LORAs beside Krea2 at a full-size
  render is still unknown.
- **Batch handoff.** Three calls queued in one step now share one local-model handoff and a
  warm renderer; the old per-call figures do not measure that batch yet.

`scripts\comfy-smoke.mjs` is the bench: it posts a graph, waits, and reports the time, the
peak the driver saw, and the file — with `--keep-warm` to measure the loop's steady state.

## Transparency

`transparent: true` sends the picture through the template's own colour key: `MaskFromColor+`
marks the matched pixels and `JoinImageWithAlpha` becomes the save node's source. No invert
node is needed — `MaskFromColor+` returns 1 where the colour matches and `JoinImageWithAlpha`
inverts what it is handed (`comfyui_essentials/mask.py`, `comfy_extras/nodes_compositing.py`).
The colour is the template's (white, tolerance 20 in the current export); `key` may name
another — `black`, `grey`, or `#rrggbb` — and the three channels are written into that node.
The tolerance is not exposed: it is a rendering property, and a model cannot see the mask to
tune it.

Measured: the saved PNG is `Format32bppArgb`, the corners are alpha 0, and ~80% of a
white-background render keys out.

**It is a colour key, not a segmenter, and that is the whole caveat.** Nothing is
understood about the picture: every pixel near white goes, including white *inside* the
subject. A test render of a pocket watch on white came back with the watch's dial
transparent along with the background — correct behaviour, wrong picture. So a transparent
render has to be asked for a subject that is not white, or a light one will come out
hollow. The tolerance is the balance: lower misses an off-white background (a render's
"white" is rarely 255), higher eats more of the subject.

For anything better than this the background remover has to be a model, which is not wired.

**A key removes pixels, not intentions.** Ask it for black on a picture whose background is
white and it takes nothing, leaving an ordinary render with a transparent request on it. So
when `key` names a colour the prompt never mentions, the reply says so — the same place and
the same reason as the flag itself.

**The capability has to be advertised or it is not there.** Measured: asked for border art
with a transparent background, the model wrote "transparent background" into the prompt and
never passed the flag, and the render came back with a background like every other picture.
An optional property that nothing mentions is an optional property a model will not use. So
`transparent` and `key` are named in the tool's description, in the Architect's
brief, and in the skill — and if a prompt asks for a cut-out in words while the flag was off,
the reply says so, because the word is the evidence and the cheapest place to catch it.

## Permission, and starting the renderer

**The card is an ordinary permission card** - Allow, Always Allow, Reject, Reject With
Reason, Stop Run - with scope `imagegen`, drawn in the chat that asked. There is no memory
check before it: Glia allocates the local model's memory, and Synapse does not inspect or
reclaim ComfyUI's usage to decide whether a render may proceed. The render asks for the
operator's GPU and a window, not for room.

**A batch is asked for** unless the project already holds its Always Allow grant; a batch
of more than one names its count on the card:

- renderer already running: *"wants to make a picture"* - half a minute of GPU, nothing opens;
- renderer down: *"wants to start ComfyUI and make a picture"* — the renderer starts
  hidden and loads for ~20 s before the render begins.

Whether it is up is asked of ComfyUI itself (`/system_stats`), never inferred from a port
being open.

Each finished `imagegen_create` or `imagegen_edit` card names the picture it saved in
its reply and wears a green **Open** chip with a **get** chip after it. Open opens the
file in its associated app on the host (a remote view opens it in its own browser tab);
get downloads it to the computer showing the page. A failed, denied or still-running
call has no saved path and neither chip. In the desktop app the shell opens the file from
its own foreground process (see `docs/notes/desktop-app.md`); the server's PowerShell
helper is only the standalone fallback.

`Always Allow` grants **that project from then on**, like any other permission card's
Always Allow. The grant is a marker file, `.project\imagegen-allow`, inside the project
itself: it survives a Synapse restart, travels with a rename, and goes when the folder is
deleted or wiped. Deleting the marker revokes it. A render loop is eight pictures, and
eight cards would teach the operator to click without reading, which is the opposite of
what a permission is for.

Auto-Permissions arms this card on the same terms as the engine's own (`autoTermsFor` on the
gate), so it counts down and answers itself when the switch is on for the project. The screen
card is still never armed: the mouse is not the GPU.

`imagegen.launch` is the script it starts. It is started **with no window at all**, through a
generated `.vbs` in `data\comfy` — `wscript //B` runs `sh.Run """<bat>""", 0, True`, which is
SW_HIDE on a process that has no console of its own to show. Three other ways were measured
on 9 Dec and each failed differently: `cmd /c start` opened a window; `cmd /c` under
`detached` still opened one (a detached child gets its own console, whatever `windowsHide`
says); and `powershell -Command Start-Process` reported success and started nothing. The bat
has no `pause` — a hidden console with nothing to press would sit there for ever. A launcher
the operator supplied may end in `pause`; the stop chip names that script as well as the folder,
so its hidden cmd is stopped too. The `.vbs` wrapper lives in `data\comfy` whichever launcher is
used, never in the operator's own ComfyUI folder. The wrapper waits on its launcher, and its
pid and launch time are recorded in `data\comfy\spawned.json`; a successful Stop removes the
marker. Exit can therefore stop a ComfyUI Synapse launched (its wrapper tree) without touching
a renderer the operator started by hand, which has no marker.

The row sits under Local LLM and mirrors it: grey is not running, green is running and
idle, yellow is starting or a picture in flight. `GET /api/imagegen/health` answers with
ComfyUI's own `/system_stats` (held four seconds, because the row is polled) and its own `/queue` —
`queue_running` is what makes a render busy. A counter inside Synapse could not see it: the
image tool's queue lives in the MCP process, which is not the server's (9 Dec: the row read
`idle` through a whole render). `POST /api/imagegen/stop` is the chip: no confirmation, and
the selectors are the **folder** (`python.exe` whose executable path starts with
`imagegen.home\`) and the configured launcher's own `cmd` (the generated one when `launch` is
blank), never a bare process name. The machine is shared; `python.exe` alone would be somebody
else's work. Stopping also revokes every live `imagegen` RAM+VRAM lease in the resource
arbiter immediately: a paused nested local turn gets its own lease back, or the next queued
project starts, instead of the pools staying held while a dead renderer times out.

**The chip is the operator's hand in both directions (10 Dec).** While the renderer is down
the same chip reads START, and `POST /api/imagegen/start` brings it up through the same
launcher a render would use — no picture, no model loaded, no permission card, because
starting costs the desktop nothing and the click is the operator's own. That is how ComfyUI
can be started from Synapse and then used in a browser. While it is coming up the chip is
disabled, the dot is yellow and the row says *starting*; ComfyUI's own answer turns the row
green, and a start that never answers gives the chip back after a minute. Health carries
that starting state to every view for starts made by a render too. A render still asks
(`imagegenUse`): it spends the card, and that is a different question from "may this window
open".

**The size leaves the graph twice, and both must agree.** `EmptyLatentImage` takes the two
`Int` nodes (`Output Width`/`Output Height`), and SeedVR2 takes `if(width > height ? width :
height)` as its `resolution`. That input means **the shortest edge** — the node's own
docstring says so — so feeding it the longer side scaled every non-square picture up until
its short edge matched the long one, then clamped it at `max_resolution` 2160: a 1440×1800
request came back 1728×2160 and took 460 s (10 Dec). Our `data\comfy\synapse_imagegen_api.json`
passes the shorter side, and the operator's editor workflow must too.

**The editor copy is the one that drifts, and it drifted again (10 Dec, 22:35).** The
editor file was still reading the *taller* side — its `easy compare` had the two Int nodes
the other way round — so an export from it would have rebuilt the slow path, and it also
carried the pre-cache SeedVR2 loaders and `CLIPLoader.device: cpu`. It was brought to
parity with the API graph: the comparator walked both graphs edge by edge and found the
compare swap as the only structural difference, the rest being four settings. The subgraph
is now **Pick Shorter Side** (it was Pick Bigger Side), the two SeedVR2 loaders cache like
ours, and the copy before the change is `data\comfy\Synapse_ImageGen2.backup-20261210-2238.json`.
**A fresh export from ComfyUI will undo the fix again**, so after any re-export check that
wire — `.project\compare-workflow.mjs <editor.json> data\comfy\synapse_imagegen_api.json`
prints every edge that disagrees and is silent when the two graphs match.
### The step on the card (9 Dec)

ComfyUI has no HTTP route that says how far a render has got: `/queue` knows *running* and
*pending*, `/prompt` knows `queue_remaining`, and `/progress` is a 404. The step lives on its
websocket, and this build sends `progress {value, max, node}` only to the client that queued
the prompt — our renders queue with `client_id: "synapse-imagegen"`, so `src/comfy-ws.js`
opens a socket with that same id (hand-rolled frames, no dependency) and
`src/imagegen/progress.js` keeps the newest step.

`GET /api/imagegen/health` returns it as `progress: {step, steps, node}` and both surfaces
read the same field: the rail row says *drawing 3 / 9* and the tool card's pill says
*Drawing 3 / 9* — the way a download says *Downloading*. Before the sampler reports it says
*Drawing*, and `execution_success` (or a sampler with no total) clears it, so a number is
never left on screen after the render. Measured on 0.37.4: 9 `progress` events for a 9-step
sampler, `execution_start` → `executing` ×16 → `execution_success`, and a foreign client id
receives only `status`.

**The row finds its tools by name, so a rename is a UI change (11 Dec).** `web/transcript.js`
decides "this call is a render" with a regular expression on the tool name — it was
`imagegen$`, so `imagegen_create` and `imagegen_edit` drew no step, no *Queued* and no time.
It now matches `imagegen`, or either new name. Every image call's target is its prompt, for
an edit as for a create: the image list stays in the body (16 Dec).

**Self-contained: the launcher travels, the install does not.** `scripts/comfy-launch.bat`
ships with the app, carrying `@COMFY_HOME@` and `@COMFY_ARGS@`; on the first render that
needs it, Synapse fills those from `imagegen.home` and `imagegen.args` and writes
`data\comfy\synapse-launch.bat`. So the flags Synapse needs (including
`--disable-auto-launch`) live in the repo, an upgrade carries them, and nothing is written
into the operator's ComfyUI folder — that folder is theirs, and its own launchers stay
untouched. `imagegen.launch` is the escape hatch: a script of their own, used instead.

The arguments default to `--windows-standalone-build --disable-auto-launch` and nothing
else. The live config runs the full-card startup — `--force-fp16`, `--preview-method none`
and `--reserve-vram 2` — because the chat model is unloaded before the render and Windows
keeps about 1.7 GB of the 16 GB card while idle. That flag set is a fact about this machine's
card; the shipped default stays plain (`AGENTS.md`: no baked-in numbers).

A portable build's own launcher (the `run_nvidia_gpu_*.bat` files) sets auto-launch and has
no `--disable-auto-launch`. Started hidden, it still opens a browser page on the operator's
desktop. The generated launcher with that script's flags plus `--disable-auto-launch` is the
way to run the same startup without the page.

Which script is actually running is a fact, not a guess: `/system_stats` returns the
process's `argv`. The shortcut is not evidence — on this machine it named the fp16 script
while the process that rendered came from a different one.

The whole flow, for anyone reading the logs: the tool posts to `/api/imagegen/use` once per
batch, with the batch's count, and the request stays open while the card is up; an allow
does not start a renderer yet. The tool posts for RAM/VRAM and waits in the machine-wide FIFO;
the response may stay open for hours, so this long POST and the permission POST use
`http.request` without an inactivity timeout (built-in fetch's hidden five-minute header
timeout aborted a queued render with `fetch failed`). After the grant the tool unloads the
local model once, asks the harness to ensure the renderer is up (idempotent even if
permission had found it running — the operator or a failure may have stopped it while
queued), and waits up to `imagegen.readySec` for the renderer to answer; when a local model
was actually unloaded, it first waits five seconds for the card's memory to settle. Then it
renders the batch, sending each call's answer as its picture lands. After the last job, with Keep
Warm off, it asks ComfyUI to unload its image models through `/free` before it reloads the
local model once and returns the final call's answer with the batch's handoff. When a
local turn starts, it also asks ComfyUI `/free` if the renderer is running and idle; it
never waits for memory to fall or stops ComfyUI to make room. A renderer that becomes
unresponsive while a render is running is reported as `rendererDown` after two missed polls,
or as `stuck` when it hits the hard timeout. Both return the failed call's error to the model
and ask the batch to kill and replace that renderer before continuing. The operator's STOP
revokes the batch lease; the recovery path refreshes that lease first, so an operator Stop
is reported as stopped and never causes an automatic restart.

## Telling the model how to prompt

Krea's own guide says a vague prompt is "an invitation to explore" — the web app puts a
Creativity slider on that, ComfyUI has none, so specificity is the dial. Measured here:
`a pocket watch with a chain, ink drawing` came back a photograph, which is the documented
behaviour, not a fault.

Two deliveries for two readers:

- `skills/image-prompting/SKILL.md` — the craft, for a model that asks for it and for a
  person reading the repository.
- **The reply itself.** A prompt under 30 words comes back with a compact version appended
  (`PROMPT_COACH`, `src/imagegen.js`), so the model that is actually rendering is taught at
  the moment it has a picture to judge. Callers pay for it; a session that cannot render
  never sees it.

**What to do with a bad picture.** The renderer has faults of its own, and the model is the
one looking: hands and fingers first, then arms and legs, lettering, placement and scale,
gaze, duplication, straight lines, light and shadow, and the one detail that defines the
subject. That list lives in `skills/image-prompting` (read on demand) with a compact version
in the brief, because it is only worth paying for by a model that actually renders. Three
rules ride with it: **five attempts per picture** and then the best one wins — a render is
half a minute of the operator's GPU and the sixth rarely beats the second; **one change per
attempt**, so the change is the evidence; and **when two attempts fail the same way the
prompt is the fault**, so the clause that caused it changes, not the seed.

The tool is offered to two roles only: the Architect (which is what Single mode is) and the
Designer. A coder is never told it exists, and since the brief is the only place a model
learns a tool is there, that line *is* the access.

The scoping limit worth knowing: the engine's MCP servers and skill paths are written
engine-wide (`ensureEngineConfig`), so there is no per-model tool or skill list to hide
behind. The binding is still the brief: the `imagegen_create` tool is visible to every
session, but only the Architect and the Designer are told it exists. The call-time gate is
the operator's permission card; the model's name no longer decides.

**The engine's own image generator is not a second route.** `ensureEngineConfig` pins
`experimental.image_generate: false` (and `video_generate: false`): the native Code Mode
`tools.generate_image` uses an external engine-provider credential and fails with `Invalid
credential` in this isolated home, while also taking the blame for the local renderer.
Switching it off leaves Synapse's `imagegen_create` as the only picture tool. The local
tool names its output under `.project/art/`; it accepts no native output-path argument.

## On a machine that has none of this

Synapse travels; ComfyUI does not. Every piece degrades to a sentence rather than an error
nobody can act on, and the order matters:

| what is missing | what happens |
|---|---|
| the `imagegen` block, or `enabled` false | the server is never registered: no tool, no card, nothing to fail |
| Glia is not answering, or has no model loaded | nothing to unload; the render goes ahead with no handoff |
| Glia's stop API rejects the call | the render is not started; the reply names the error |
| ComfyUI, and no `launch` configured | the card asks; the answer is "not running and no launcher is configured" |
| ComfyUI, and a `launch` that does not exist | the card asks; the launch reports the path that is missing |
| a launcher path with a space or `&` | refused before anything is spawned — a shell command built from a path is a second command waiting to happen |
| the harness not answering | "could not ask for permission", with the reason |

The prompt never reaches `app.log`: the line names the project and whether a window opened,
because a prompt is the operator's own text and can name people or describe work that has no
business in a log read for debugging. The card shows it in the chat that asked, which is
where it belongs.

## Config

```json
"imagegen": {
  "enabled": false,          // the harness offers the tool to every session when true
  "url": "http://127.0.0.1:8188",
  "engine": "http://127.0.0.1:8080",   // Glia; its control API unloads and reloads the model
  "workflow": "",            // empty = data\comfy\synapse_imagegen_api.json
  "editWorkflow": "",        // empty = data\comfy\synapse_image_edit_api.json
  "output": "",              // ComfyUI's output root; the prefix picks the subfolder
  "input": "",               // where references are uploaded; blank = the `input` beside `output`
  "timeoutSec": 300,
  "home": "",                // the ComfyUI install; blank = Synapse never starts it
  "args": "--windows-standalone-build --disable-auto-launch",
  "launch": "",              // a script of your own, instead of the generated one
  "readySec": 120,
  "keepWarm": false
}
```

The server is registered into the engine only while `enabled` is true, and the engine
config is written at engine start — so switching it on takes a Synapse restart.

**Change these through the app — `PUT /api/config` — never by editing the file under a
running Synapse.** The app holds its own copy and writes it back, so a file edit reverts
silently and looks like a setting that did not take. It cost two attempts here: `launch`
went back to the wrong script, and `keepWarm` went back to true, each with the file saying
otherwise afterwards. The route is the same one Settings uses: read the config, change the
field, put it back — and the values apply on the next tool call, because the server reads
the file for every render.
