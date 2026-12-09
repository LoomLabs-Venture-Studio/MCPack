# MCPack brand kit

The logo, icons and images for MCPack, and how to use them.

## The mark

<img src="mcpack-mark.svg" width="96" height="96" alt="The MCPack mark">

The mark is a gate seen head-on. Its two violet halves, shaped like the angle brackets of code, close around one tool call: the orange diamond. The diamond is the decision shape of a flowchart. MCPack decides every call before it runs. The gaps at the top and bottom are where the gate opens.

## Files

| File | What it is | Use it for |
| --- | --- | --- |
| `mcpack-mark.svg` | The mark alone, on a transparent background. | Avatars, slides, anywhere the name is already shown. Works on dark and light backgrounds. |
| `mcpack-logo-dark.svg` | The mark and the "MCPack" wordmark in light text. | Dark backgrounds. |
| `mcpack-logo-light.svg` | The mark and the wordmark in dark text. | Light backgrounds. |
| `favicon.svg` | The mark on a dark rounded tile. | Browser tab icon, and the logo in the docs site header (the header is violet). Use it wherever the background is violet, orange or busy. |
| `favicon-32.png` | `favicon.svg` at 32 × 32 px. | Browsers that do not show SVG icons. |
| `apple-touch-icon.png` | The mark on a full square, 180 × 180 px. | iOS home screen icons. iOS rounds the corners itself. |
| `banner-dark.svg`, `banner-light.svg` | 1280 × 320 banners: the logo, the tagline and one line. | The top of the repository README, through `<picture>` so the reader's colour scheme picks one. The README links them by absolute URL on `main` (`https://raw.githubusercontent.com/LoomLabs-Venture-Studio/MCPack/main/docs/assets/brand/…`), because the same text is also served as `docs/docs.md` on the docs site and on npm, where relative paths break. |
| `social-card.png` | 1280 × 640 px, under 1 MB. | The repository's social preview (GitHub: Settings, General, Social preview). Key content stays inside the central 1120 × 520 px. |
| `social-card.svg` | The editable source of `social-card.png`. | Changing the card. Regenerate the PNG afterwards (see below). |

All text in the SVGs is outlined to paths, so the files render the same without Inter installed. The SVGs have no external references and no embedded images.

## Palette

The same colours as the docs site (`docs/assets/stylesheets/extra.css`).

| Name | Hex | Role |
| --- | --- | --- |
| void | `#030508` | Deepest background |
| bg | `#060A12` | Dark background; the favicon tile; light-theme text |
| surface | `#0C1018` | Raised dark surface |
| surface-2 | `#121824` | Second raised surface |
| border | `#1A2030` | Borders and dividers on dark; secondary text on light |
| muted | `#6B7A90` | Muted UI on dark (decoration only: 4.5:1 on bg, just at the text limit) |
| text | `#C8D0DC` | Body text on dark |
| bright | `#F0F4F8` | Headings and the wordmark on dark; light background |
| violet | `#8B5CF6` | Primary. The gate halves |
| violet lit | `#A78BFA` | Violet on dark where more contrast is needed |
| violet dim | `#6D28D9` | Violet on light where more contrast is needed |
| orange | `#F97316` | Accent. The call. Use it sparingly |
| orange lit | `#FB923C` | Orange on dark, hover states |
| green | `#10B981` | Success states |
| red | `#EF4444` | Error and refusal states |

On white, orange alone has a contrast of only 2.8:1. In the mark it is held by the violet gate. Do not use orange for text or thin lines on light backgrounds.

## Clear space and minimum size

- **Clear space:** keep at least a quarter of the mark's height clear on every side of the mark and the logos. For a 64 px mark that is 16 px.
- **Minimum size:** 16 px for the mark (in a browser tab, use `favicon.svg`); 24 px tall for the logos (about 100 px wide).
- **Do not** recolour, stretch, rotate, outline or add effects to the mark. Do not set the wordmark in another font. Do not put the bare mark on violet or orange: use `favicon.svg`.

## Type

- **Inter** by The Inter Project Authors, under the [SIL Open Font License 1.1](https://github.com/rsms/inter/blob/master/LICENSE.txt) (version 4.1 from [rsms/inter](https://github.com/rsms/inter)). The wordmark is Inter Display Bold at −1% tracking. The banners and the card use Inter Display Bold, Inter Display SemiBold and Inter Medium. All are outlined.
- **JetBrains Mono** is the code font of the docs site, also under the SIL Open Font License 1.1. The brand images do not use it.

## Regenerating the PNGs

The PNGs were rendered from the SVGs with headless Google Chrome at a device scale factor of 1. From the repository root, the social card is:

```bash
chrome --headless=new --hide-scrollbars --force-device-scale-factor=1 \
  --window-size=1280,640 --screenshot=social-card.png \
  docs/assets/brand/social-card.svg
```

`favicon-32.png` is `favicon.svg` drawn at 32 × 32 px with a transparent background. `apple-touch-icon.png` is the mark's 64-unit box scaled to 62% of a 180 × 180 px `#060A12` square, with no transparency.
