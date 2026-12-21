---
name: image-prompting
description: How to write a prompt for the local Krea 2 renderer so it makes the picture you meant instead of a plausible one. Use before writing an image prompt, or after a render came back wrong — it explains why a bare subject gets photographed, how to pin a medium and a look, how to keep a set of images consistent, and how to get a transparent background that does not eat the subject.
---

# Prompting the local image model

The renderer is **Krea 2, turbo** — nine steps, guidance 1. Two facts decide
everything below, one from Krea and one measured here.

1. **A vague prompt is an invitation to explore.** Krea say it plainly: Krea 2 "reads a
   simple prompt as an invitation to explore — it surfaces the natural diversity inside
   the idea instead of locking onto one interpretation." Ask for *a pocket watch* and you
   will get photography, illustration and 3D, all of them valid readings of your four
   words.
2. **Specificity is the only dial you have.** Krea's own remedy: "the more detail you give
   — style, medium, lighting, composition — the tighter the model's output range becomes."
   Their web app puts a Creativity slider on this (Raw renders only what you described,
   Medium fills gaps for you). The ComfyUI graph has no slider, so specificity *is* the
   slider, and it is set by how much you write.

Measured here: the prompt `a pocket watch with a chain, ink drawing` came back as a
photograph. Four words of subject, two of style, and the model did the rest. That is not
the renderer misbehaving; it is the documented behaviour.

## The shape

One dense paragraph, in this order. Not a tag list — Krea and the FLUX family it descends
from both follow natural sentences better than comma piles.

1. **Subject and action, with the medium riding along.** `A dark pencil drawing of a
   pocket watch lying open on a folded map` — the medium belongs in the same sentence as
   the subject, so it cannot be lost.
2. **Setting and background**, stated plainly and last among the scene words. `Plain pure
   white background` when you want one.
3. **Composition and camera.** `Close-up`, `wide horizontal`, `isometric top-down view`,
   `centred`, `lots of empty space on the left`.
4. **Lighting.** `Soft, diffuse light`, `single hard light from the upper right`, `flat
   even light`. Krea's own examples always end this way.
5. **Two or three style adjectives.** `Bold and minimal`, `muted earthy palette`, `high
   contrast monochrome`.

Then stop. Past that you are writing prose for yourself.

## The rules that change the result

**Say absence by describing what is there.** There is no negative prompt anywhere in this
pipeline — guidance 1 means the sampler has no second conditioning to push against, and
Krea's family does not support one. `No trees` does not clear a forest; `an empty stone
plain under a flat sky` does.

**Be exhaustive about the look, not the story.** Five sentences on the plot of the scene do
less than one sentence naming the line quality: `dark pencil drawing, loose lazy black
outlines, unshaded line art, zero shading, no colour`. That redundancy is the point — it is
four different ways of refusing the photo prior.

**Name the use.** `For a game manual`, `an inventory icon`, `editorial illustration`. It
pulls the output toward that genre's conventions far more cheaply than adjectives.

**One style block, reused verbatim.** For a set — a manual, a run of icons — write the
style sentence once, then change only subject, pose and camera per image. A model that
reinvents the style each call produces ten images that look like ten different books. Paste
the same words every time.

**Hold the seed while you edit words, change it to shop for a look.** Same seed plus a
reworded prompt is a real comparison. A new seed on every attempt means you never know
whether the change or the dice did it.

**Don't put the size in the prompt.** Width and height are arguments to the tool; the prompt
describes the picture, not the canvas.

**For a new image, pick a resolution; don't invent one.** `imagegen_create` takes `width` and
`height` from 1440×1440, 1440×1800, 1216×2160, 1440×2160 — or its mirror when the picture is
portrait. Anything else is snapped to the nearest and the reply says which. Choosing from the
list is the difference between getting the shape you wanted and being told what you got.

**For an edit, keep the input's resolution unless you need a custom one.** Leaving `width` and
`height` off `imagegen_edit` keeps the input image's size. Passing both requests a custom output:
up to 2560 pixels on either side and about 4.2 megapixels in total. There is no preset list for
an edit — a reasonable size is used as given, and an oversized one is refused so you can pass a
smaller size.

**Transparent backgrounds.** `transparent: true` keys out near-white by colour, so the
prompt must ask for `plain, even, pure white background` **and** the subject must not be
white — a white dial, a white shirt, a blank page will be cut out with the background. Ink
and line art over white is a bad candidate; a coloured or dark subject is a good one.

## Two examples

An illustration for a manual page:

```
A dark pencil drawing of a brass oil lantern hanging from an iron hook, loose lazy black
outlines, unshaded line art, zero shading, muted sepia tone on ivory paper. Centred, full
object in frame, generous empty margin around it. Soft flat light. Bold and decorative,
like a Victorian field-guide plate.
```

An inventory icon, cut out:

```
A painted game inventory icon of a coiled hemp rope, thick clean outlines, flat cel
shading, warm brown and ochre. Centred on a plain, even, pure white background, the whole
object in frame. Even flat light, no cast shadow.
```

## What to look for when the file opens

These are this renderer's faults, in the order they cost most. Each is a reason to remake
— not a reason to keep poking at a picture that is otherwise right.

- **Hands and fingers.** Too many, too few, fused into one shape, bent backwards. The
  commonest fault and the hardest to prompt away: pose the subject so the hands are not
  the focus — in pockets, holding one object, out of frame.
- **Arms and legs.** A third arm, a leg joining the body in the wrong place, two limbs
  becoming one. Extra limbs are the classic; ask for a simpler pose.
- **Lettering.** A crooked baseline, a misspelling, glyphs that are almost letters. Small
  text is mush at any size — ask for fewer and larger words, or none.
- **Placement and scale.** An object floating a hand's width off the ground, a prop the
  wrong size for the figure, two things intersecting that cannot.
- **Gaze and faces.** Eyes pointing apart, a pupil missing, a profile carrying two sets of
  features, a smile running past the face.
- **Duplication.** The same figure twice, half a second one, cloned props, mirrored faces.
  Wide canvases invite it.
- **Straight lines and perspective.** Doorways, tables, horizons and parallel edges that
  bow or converge wrongly. Architecture and furniture are its weakest ground.
- **Light and shadow.** Shadows pointing two ways, a cast shadow with nothing casting it,
  light arriving from two sides at once.
- **The detail that defines the subject.** The wrong breed, the wrong tool, a missing
  feature — a lantern with no wick. Style can be forgiven; the one fact the caller needed
  cannot.

## Stop at five

Five attempts is the ceiling for one picture. A render is half a minute of the operator's
GPU, and the sixth almost never beats the second. Keep the best file you have, say which
one it is and why, and stop: a picture with one flaw is better than a perfect one that
never arrives.

It's more efficient to fix several things at once.

**Every render goes in the chat.** The operator cannot see a file you opened; post the picture
where they can: `![what it shows](.project/art/<file>.png)`. It becomes a chip that opens on
hover, and it costs one line.

**Learn from your own prompts.** When two attempts fail the same way, the prompt caused it:
change the clause that produced the fault — `arms crossed` becomes `hands in pockets`, `a
crowd` becomes `one figure` — and keep everything else, the style block especially,
identical. A fresh seed on every attempt hides which change did the work.

Sources: [Krea 2 prompting guide](https://www.krea.ai/blog/explorative-prompting-krea-2),
[Krea 2 user guide](https://www.krea.ai/docs/user-guide/features/krea-2).
