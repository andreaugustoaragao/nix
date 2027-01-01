---
name: draw-boxes
description: "Locate one or more targets in an image using OMP eval's judge(type='box'), draw labeled bounding boxes onto a copy of the image, and display the annotated result."
---

# Draw bounding boxes with `judge`

Use OMP's `eval` (`language="py"`) `judge()` API with `type: "box"` to localize one or more targets on the same image, render labeled bounding boxes onto a fresh copy of that image, and display the annotated image inline.

## 1. Gather image and targets

- Resolve the source image to a local file path (accept a path relative to cwd, an absolute path, or a user-attached image saved/referenced locally). Never overwrite the original image.
- Accept one or more target questions/descriptions for that image (inline list, bulleted list, or numbered items). If the user supplied an image without targets, ask them what targets to locate.
- **Multiple questions on the same image**:
  - In a single turn, batch **all** targets into **one** `await judge(...)` call over the same `images=[image_path]`.
  - For follow-up questions on the same image in later turns, keep the prior detections in memory (top-level `eval` state persists across turns) and re-render all boxes together from the unmodified source image so boxes never stack on top of stale drawings.

## 2. Query `judge` strictly with `type: "box"`

- Always call `await judge(state, questions, images=[image_path])` in Python `eval`.
- Pair each target `i` with both a presence gate (`type: "bool"`) and a box query (`type: "box"`, `image: 0`) in the **same** `questions` dict, because `type: "box"` always returns coordinates even when the target is absent:
  - `f"present_{i}"`: `{"type": "bool", "instructions": f"Is {target} clearly visible in the image?"}`
  - `f"box_{i}"`: `{"type": "box", "instructions": target, "image": 0}`
- Draw a box when `present >= 0.5` (unless the user explicitly asks to force-draw absent or low-confidence targets). Report absent targets (`present < 0.5`) in the summary table without drawing them.
- **Strict fail-fast rule (no fallback)**:
  - Never substitute `completion()`, vision chat models, or manual coordinate guesses for `judge(type="box")`.
  - If `judge()` raises an error indicating no judge candidate answers box questions (e.g., `no judge candidate answers box questions`), **stop immediately**, quote the exact error, and inform the user that OMP enables native `type: "box"` only on box-capable judge backends — including local `local-decision/d1-2b` (`api: "typesafe"`), which natively supports both `bool`/`noul` and `box` in a single forward pass, as well as TypeSafe Jev 1.14+ (`typesafe`) and `openrouter-decisions` — whereas non-box-capable backends (such as `nace-systemone`, `openai-decisions`, `google-decisions`, or `clef-flash` alone) do not support `type: "box"`.

## 3. Draw boxes and verify visually

Run this workflow in `eval` (`language="py"`):

```python
import os
import time
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

PALETTE = [
    (255, 75, 75),    # coral red
    (0, 145, 235),    # sky blue
    (255, 196, 0),    # amber
    (46, 213, 115),   # emerald
    (181, 101, 255),  # violet
    (255, 105, 180),  # pink
    (163, 230, 53),   # lime
    (255, 138, 43),   # orange
]

async def judge_and_draw(
    image_path: str,
    targets: list[str],
    *,
    out_path: str | None = None,
    presence_threshold: float = 0.5,
    force_draw: bool = False,
    prior_detections: list[dict] | None = None,
    prior_timings: list[dict] | None = None,
) -> tuple[list[dict], list[dict], str]:
    src = Path(image_path).expanduser().resolve()
    questions = {}
    for i, target in enumerate(targets):
        questions[f"present_{i}"] = {
            "type": "bool",
            "instructions": f"Is {target} clearly visible in the image?",
        }
        questions[f"box_{i}"] = {
            "type": "box",
            "instructions": target,
            "image": 0,
        }

    t0 = time.perf_counter()
    answers = await judge(
        "Locate each requested target in the attached image.",
        questions,
        images=[str(src)],
    )
    elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)

    timings = list(prior_timings or [])
    call_num = len(timings) + 1
    timings.append({
        "call": call_num,
        "targets": list(targets),
        "questions": len(questions),
        "elapsed_ms": elapsed_ms,
    })
    print(f"judge call #{call_num} ({len(targets)} targets, {len(questions)} questions): {elapsed_ms:.1f} ms")

    detections = list(prior_detections or [])
    for i, target in enumerate(targets):
        present_prob = float(answers[f"present_{i}"]["bool"])
        box_ans = answers[f"box_{i}"]
        box = box_ans["box"]
        conf = float(box_ans.get("confidence", 0.0))
        drawn = force_draw or present_prob >= presence_threshold
        detections.append({
            "call": call_num,
            "judge_ms": elapsed_ms,
            "label": target,
            "present": present_prob,
            "confidence": conf,
            "box": {
                "left": max(0.0, min(1.0, float(box["left"]))),
                "top": max(0.0, min(1.0, float(box["top"]))),
                "right": max(0.0, min(1.0, float(box["right"]))),
                "bottom": max(0.0, min(1.0, float(box["bottom"]))),
            },
            "drawn": drawn,
        })

    base = Image.open(src).convert("RGBA")
    w, h = base.size
    overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    odraw = ImageDraw.Draw(overlay)

    stroke = max(3, round(min(w, h) * 0.004))
    font_size = max(14, round(min(w, h) * 0.022))
    try:
        font = ImageFont.load_default(size=font_size)
    except TypeError:
        font = ImageFont.load_default()

    placed = []
    for idx, det in enumerate(detections):
        b = det["box"]
        x0, x1 = sorted((b["left"] * w, b["right"] * w))
        y0, y1 = sorted((b["top"] * h, b["bottom"] * h))
        det["pixels"] = (round(x0), round(y0), round(x1), round(y1))
        if not det["drawn"] or x1 <= x0 or y1 <= y0:
            det["drawn"] = False
            continue
        color = PALETTE[idx % len(PALETTE)]
        odraw.rectangle([x0, y0, x1, y1], fill=(*color, 36), outline=(*color, 255), width=stroke)
        placed.append((idx, det, color, x0, y0, x1, y1))

    pad_x = max(6, font_size // 3)
    pad_y = max(3, font_size // 5)
    for idx, det, color, x0, y0, x1, y1 in placed:
        text = f"#{idx + 1} {det['label']} ({det['confidence']:.0%})"
        tb = odraw.textbbox((0, 0), text, font=font)
        tw, th = tb[2] - tb[0], tb[3] - tb[1]
        bw, bh = tw + 2 * pad_x, th + 2 * pad_y

        bx0 = max(0.0, min(x0, w - bw))
        by0 = y0 - bh - 2
        if by0 < 0:
            by0 = min(y0 + stroke, h - bh)
        odraw.rectangle([bx0, by0, bx0 + bw, by0 + bh], fill=(*color, 235))
        luma = 0.299 * color[0] + 0.587 * color[1] + 0.114 * color[2]
        fg = (15, 15, 15, 255) if luma > 135 else (255, 255, 255, 255)
        odraw.text((bx0 + pad_x - tb[0], by0 + pad_y - tb[1]), text, fill=fg, font=font)

    annotated = Image.alpha_composite(base, overlay).convert("RGB")

    cwd = Path.cwd().resolve()
    if out_path is not None:
        dest = Path(out_path).expanduser().resolve()
    else:
        try:
            src.relative_to(cwd)
            dest = src.with_name(f"{src.stem}.boxes.png")
        except ValueError:
            dest = cwd / f"{src.stem}.boxes.png"
    dest.parent.mkdir(parents=True, exist_ok=True)
    annotated.save(dest, format="PNG")

    preview = annotated.copy()
    preview.thumbnail((1000, 1000))
    print(preview)

    try:
        display_src = str(dest.relative_to(cwd))
    except ValueError:
        display_src = os.path.relpath(dest, cwd)
    return detections, timings, display_src
```

## 4. Return format

1. Display the annotated image inline using a standalone `<img>` line referencing the saved cwd-relative path:

   ```html
   <img src="path/to/image.boxes.png" alt="Annotated bounding boxes">
   ```

2. Include a compact Markdown table with one row per target: `#`, `Call`, `Target`, `Status` (`drawn` / `absent`), `P(present)`, `Confidence`, `Normalized (L, T, R, B)`, and `Pixels (x0, y0, x1, y1)`.
3. Report how long each `judge()` call took (call number, target/question count, and wall-clock duration in ms/s) — including every prior call when answering follow-up questions on the same image.
4. Mention the saved output path and invite follow-up questions on the same image if the user wants to add more boxes.
