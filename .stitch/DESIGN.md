# Design System: Jin Architecture-First Coding Workbench

**Stitch Project:** Jin UI Refresh (`projects/14431500610591308002`)

## 1. Visual Theme & Atmosphere

A calm, surgical, precision-engineered desktop IDE and architectural workbench. Inspired by architectural drafting tables and modern systems tooling (Linear, Zed, Raycast), the interface replaces noisy translucent glassmorphism, glowing gradients, and micro-sized badge clutter with high-contrast charcoal surfaces, crisp 1px structural hairlines, generous breathing room, and disciplined typographic hierarchy.

- **Mood:** Utilitarian, composed, trustworthy, distraction-free.
- **Density:** Balanced Workstation (6/10) — dense enough for multi-pane engineering context (navigation rail, architecture map, agent chat), spacious enough that every label and node card breathes.
- **Elevation Philosophy:** Flat structural layering separated by 1px borders and subtle luminance shifts (`#0C0D10` → `#121419` → `#181B22`) rather than heavy drop shadows or stacked backdrop blurs. Shadows are reserved strictly for floating canvas toolbars, popovers, and modal dialogs.

## 2. Color Palette & Roles

### Neutral Surfaces & Structural Ink (Graphite / Zinc Scale — Zero Pure Black)

- **Obsidian Canvas** (`#0C0D10`) — Primary application background and architecture graph void.
- **Slate Panel** (`#121419`) — Sidebars (Left Panel, Chat Panel), TopBar, and secondary panes.
- **Graphite Surface** (`#181B22`) — Elevated cards, architecture module/file nodes, composer box, modal body.
- **Elevated Control** (`#1F232C`) — Interactive inputs, hover states, secondary buttons, segmented controls.
- **Hairline Border** (`#262A34`) — Default 1px structural dividers, panel separators, and card strokes.
- **Strong Border** (`#343A47`) — Active panel focus, hovered node borders, and interactive outlines.

### Typography Ink

- **Alabaster Ink** (`#ECEEF2`) — Primary headings, node titles, active labels, body copy.
- **Cool Slate** (`#8F96A3`) — Secondary descriptions, responsibilities, inactive tabs, helper text.
- **Muted Graphite** (`#5C6370`) — File paths, timestamps, disabled text, placeholder copy.

### Accent & Semantic Roles (Max 1 Brand Accent, Saturation < 80%)

- **Mineral Teal** (`#34A398`) — Single primary accent for primary CTAs (Approve, Send, Open Project), active rail indicators, focus rings, and selected architecture nodes. (Soft tint surface: `rgba(52, 163, 152, 0.12)`).
- **Sage Green** (`#3FB984`) — Semantic status for added architecture nodes (`+`), passing verification checks, and ready provider indicators.
- **Drafting Amber** (`#D99B38`) — Semantic status for pending approval gate (`in_review`), modified architecture nodes (`~`), and medium-risk warnings.
- **Muted Coral** (`#E05D6F`) — Semantic status for removed nodes (`−`), stale proposals, scope violations, and errors.

### Light Theme Parity Tokens (Optional Toggle)

- **Drafting Paper** (`#F6F7F9`) — Light canvas background.
- **Pure Sheet** (`#FFFFFF`) — Elevated light panels and node cards.
- **Charcoal Ink** (`#14161B`) — Primary light-mode text.
- **Deep Teal** (`#1F7A70`) — Light-mode primary accent for accessible contrast.

## 3. Typography Rules

- **Display & UI Sans:** `Geist` (fallback: `SF Pro Text`, `Segoe UI`, system-ui). Crisp geometric proportions, tight tracking (`-0.02em`) on headlines and section headers, weight-driven hierarchy (`600` Semibold for headings/titles, `500` Medium for buttons/tabs, `400` Regular for prose). `Inter` is explicitly banned.
- **Technical Monospace:** `JetBrains Mono` (paired with `Maple Mono NL NF CN` in desktop runtime for crisp CJK alignment). Used exclusively for file paths, symbol signatures, Git branch names, diff counters (`+3 ~2 -1`), WAL ordinals, and numerical telemetry.
- **Minimum Legibility Floor:** Body copy at `13px` (`0.8125rem`) with `1.55` line-height; secondary labels and metadata at `11px–12px` (`0.6875rem–0.75rem`). Sub-10px unreadable micro-text (`8px`–`9px`) is strictly banned.

## 4. Component Stylings

- **Buttons:** Subtly rounded (`6px–8px`), flat fill with crisp borders, tactile `-1px` / `scale(0.99)` press state. Primary CTA uses solid **Mineral Teal** (`#34A398`) with dark charcoal text (`#081211`) — zero neon outer glow or gradient sheen. Secondary buttons use **Elevated Control** (`#1F232C`) with **Hairline Border** (`#262A34`).
- **Cards & Architecture Nodes:** Gently rounded (`10px`) with `1px solid #262A34`. L0 Module regions use subtle header bands (`#181B22`) with clean inner padding; L1 File cards display clear kind badge, title, monospace path, and right-aligned diff marker (`+` / `~` / `−`). No overlapping elements or corner badges obscuring text.
- **Navigation Rail & TopBar:** Slim `44px` TopBar with maximum 4 focused clusters (Brand + Project/Branch, compact Architecture Summary, Scan/Review Gate Status, Action Icons). Left `44px` Activity Rail with clear `2px` Mineral Teal left active bar.
- **Inputs & Composer:** Label placed cleanly above input; `1px solid #262A34` border shifting to `#34A398` on focus with a subtle `2px` focus ring. Chat composer anchors cleanly at bottom of right panel with inline model chip, image attachment trigger, and primary send/stop action.
- **Status Chips & Badges:** Pill-shaped (`999px`) or compact `6px` tags, minimum `11px` readable text, muted tinted background (`10–12%` opacity) without heavy borders.
- **Loaders & Empty States:** Dimension-matched skeletal shimmer placeholders for scanning/loading panels; composed architectural line-art empty states with clear next-step actions.

## 5. Layout Principles

- **Three-Zone Desktop Workbench:**
  1. **Left Zone:** `44px` Icon Activity Rail + collapsible `320px` Drawer (`Intents` / `Files` / `Git`).
  2. **Center Zone:** Dominant Architecture Map Canvas (`flex-1`) with optional top `ReviewBar` approval banner when a proposal is pending, and a centered floating bottom control pill (Zoom, Fit, L0/L1/Facet depth toggle, Diff filter).
  3. **Right Zone:** `380px–420px` Agent Chat & Execution Trace panel with clean vertical rhythm and uncluttered message cards.
- **Modal Architecture:** Review Gate Dialog uses a wide (`1120px` max) split layout — top 4-step pipeline indicator (`Proposal → Approval → Implementation → Verification`), left live Architecture Diff preview, right structured Intent, File Whitelist, Reuse Plan, and Risk Audit.
- **Spacing:** Consistent `4px` base scale (`8px`, `12px`, `16px`, `24px`). Generous `16px–20px` internal card padding in modals and welcome cards; crisp `12px` padding inside workbench sidebars.

## 6. Motion & Interaction

- **Restrained Precision:** Fast `150ms–180ms` `cubic-bezier(0.16, 1, 0.3, 1)` transitions for panel collapse, drawer switching, and hover highlights.
- **Hardware-Accelerated Only:** Animate only `transform` and `opacity`. Full support for `reduce-motion` preference.
- **Active Agent Feedback:** Subtle pulsing Mineral Teal status indicator dot during live scanning or implementation; zero bouncing icons or decorative particle animations.

## 7. Anti-Patterns (Banned)

- No neon cyan/purple outer glow shadows or multi-color radial background blobs.
- No heavy translucent `backdrop-blur` stacked across every nested sidebar and card.
- No `Inter` font and no generic serifs.
- No pure `#000000` black.
- No unreadable `8px`–`9px` micro-labels or overcrowded chip bars in the TopBar.
- No fabricated metrics or fake telemetry numbers in mockups — use realistic Jin domain data (L0/L1 nodes, WAL entries, real file paths).
- No emojis anywhere in the UI chrome.
