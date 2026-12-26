---
name: control-ui
description: The rules for Nightporter's control UI. Text, layout, behaviour, which component to reuse, and the checks to run. Use it before you add, change, restyle, review or reword anything an operator sees in ui/ (a screen, panel, form, table, dialog, button, label, empty state, error message or chart), including a small copy change. Also use it when a server change adds a message, a status or a field that a screen will show.
---

# Control UI

One person runs an agent from this UI, often on a phone. Each screen shows what they act on and nothing else.

`docs/control-ui-design.md` (sections 7, 8 and 14 to 17) says how the UI is built and why. This skill is the short version for every change. Read section 17 too before you add a form, an action, a list or text that the agent wrote.

## Steps

1. Read the screen you change and its siblings in `ui/src/views/`. A change to one applies to all that show the same thing.
2. For a large redesign (a new structure for a screen or for the shell), draw about 3 options that differ in structure, not only in style. Look at how good products solve the same problem first. Then stop and wait for the owner to choose. Smaller changes need no options.
3. Build it from the components below. Add a component only when none fits.
4. Look at your own result as a critic. For each word, border, number, icon and button ask: what would the operator do differently without it? Nothing means delete it. Do this before you show it.
5. Remove what the change leaves behind: props, helpers, CSS classes, query keys, response fields and routes with no use, and their tests.
6. Run the checks at the end of this page.

## Never remove

Less text never means less safety. These stay on the page, and never go in a tooltip:

- what an operator needs to judge a request: what it does, on what, its exact arguments, and that untrusted content may have shaped it
- errors, warnings and steps that have to be done
- what a confirmation deletes or cannot undo

Shorten their words and keep the fact.

## Text

- Delete all text the operator can act without. Do not explain what the label already says.
- Write plain, literal words. No slogans, cute headings or "X, not Y".
- Use words the operator knows, never names from the code. One term for one thing on every screen, in the docs and in messages (see "Words").
- Show each fact once on a page.
- An input has one label. No line under it, except an error. What only some people need goes in `help`, behind the "?".
- A button names its act: "Create routine", "Delete webhook". Never "Submit", "Save" or "OK". "Cancel", "Close" and "Back" are fine.
- Sentence case. No small headings above headings, no "01", "02", no capitals for looks.
- Do not join words with a dot, a bar or a dash. Use a sentence, two lines, or space between two elements.

## Less UI

- Leave out what nobody acts on: counts, timestamps, number tiles and share bars.
- As few borders as possible, and never one inside another. A panel is a flat colour with no border.
- No coloured left border as an accent.
- A badge is for an exception that has to be noticed. A normal state is plain text.
- Colour carries meaning only: `--warn`, `--danger` and `--accent` for what is measured.
- No glow, gradient, pulsing dot or decorative icon. No sparkles icon. An icon matches its meaning.
- Hide a section that does not apply. Show an empty state only where the screen is about it, and give it a button only when the operator can add what is missing.

## Layout

- Related items sit close together, with larger gaps between groups. Use `--s1` to `--s8`.
- A control sits next to what it changes.
- The main content is visible without scrolling on a 14-inch laptop. Check narrow widths too.
- Each screen has one dominant element.
- Stay in the shared page container. Use its width before wrapping or cutting text, and add no `max-width` to text.
- Edges line up exactly, and controls side by side have the same size.
- Nothing moves when it loads, is hovered or is selected. Never change font weight on selection.

## Behaviour

- A row that opens something is clickable as a whole, with an arrow that shows before the pointer is on it.
- Summary first. A long list shows its first rows and a button for the rest.
- One skeleton in the shape of the final layout, until the data is there. Never two in a row, and never an empty state while loading.
- One `variant="primary"` button on a screen.
- Never open a dialog from a dialog. Use a step in the same one, or an inline question.
- A tab, a filter and a search are kept in the address.

## Consistency

- Reuse the component that exists, and change all sibling screens together.
- Simple is not bland: each screen keeps one strong anchor.
- Show a brand's logo in place of its name where the repo has one. Do not draw one yourself, and ask before adding a package for logos.
- Monospace is for literal machine text: code, commands and ids. Options in a dropdown or a menu use the body font.
- Charts have straight lines and square marks, and always show a point that stands alone.

## Which component

| For | Use |
| --- | --- |
| A section | `Panel` (`plain` when the cards in it are panes of their own, `help` for the "?") |
| A button | `Button`, with `primary` once on a screen, `danger` for what destroys, `ghost` for the quiet ones |
| A state | `State`, `Status`, `Outcome`, `EventStatus`, which draw a badge only for an exception |
| A table | `DataTable`, with `href` when a row opens a page and `opens` when it opens in place |
| A list row that opens | `.row` with a `.row-cover` link or button, as in `WaitingList` |
| Details most people skip | `Disclosure` |
| An explanation some people need | `HelpTip`, or `help` on `Panel`, `Field` and `Check` |
| A form control | `Field`, `Check`, `Select`, with `FormProblem` for what went wrong |
| A form that saves a record | `useRecordDraft` and `Unsaved` |
| Loading, an error or the data | `QueryView`, with `ScreenSkeleton` for a whole screen |
| More of a list the server pages | `LoadMore`, and `SearchBox` with `useSearch` to search on the server |
| A tab or filter in the address | `useChoice` for a few choices, `useFilter` for any value |
| A change | `useAction`, which shows a toast. Pass `refused` when a successful answer can still be a no, or the failure gets a green tick |
| A question before a step that cannot be undone | `useConfirm` with `tone: "danger"` |
| A reply from the agent | `Markdown`, only in a conversation. What the operator decides on is shown exactly as stored |
| A box that scrolls | `useScrollFocus`, so the keyboard can reach it |
| Bars, a limit, a time | `BarChart`, `LimitMeter`, `Ago` |

They are in `ui/src/components/`, and the hooks in `ui/src/lib/`. Words for states, times, money and sizes come from `ui/src/lib/format.ts`. Colours, space and radii come from `ui/src/styles/tokens.css`; never write a new colour in a rule.

## Words

| Say | Not |
| --- | --- |
| conversation | session, thread |
| read untrusted content | tainted |
| approve, deny (a waiting action) | accept, reject |
| Pause agent, Resume agent | stop, STOP file |
| what `outcomeWord`, `eventStatus` and `DECISIONS` return | the raw status |

When a new thing needs a name, search `ui/src` and `docs/control-ui.md` for the one it has already.

## A new screen

Add it to `VIEW_IDS` and `VIEWS` in `ui/src/lib/route.ts`, `ui/src/view-registry.ts` and `VIEW_ICONS`. Give it a section in `docs/control-ui.md` and a line in the `stills` scene of `scripts/readme-media.ts`. First ask whether a tab or a section of a screen that exists would do.

## Checks

These three print nothing today:

```bash
grep -rnE '·|•' ui/src --include=*.tsx
grep -rniE 'text-transform: *uppercase|gradient\(|border-(left|inline-start):|infinite' ui/src/styles
grep -rnE '#[0-9a-f]{3,8}\b|rgb\(' ui/src/styles/{base,components,views}.css
```

Then:

```bash
bun run check
bun run build
bun scripts/ui-smoke.ts    # every screen at phone, tablet and desktop sizes, in both themes
```

`ui-smoke.ts` finds buttons and labels by their words, so change them there too: it fails in CI when a name no longer matches or fits two controls. It writes pictures to `.temp/ui-smoke`. Look at the ones of the screens you changed, light and dark, phone and desktop. It skips itself without Chromium. When it did, say that nobody has seen the result.

Update `docs/control-ui.md` when what a screen shows changes, and run `bun scripts/readme-media.ts` for its pictures.
