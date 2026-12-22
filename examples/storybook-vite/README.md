# Storysync example: Vite + React + Storybook

A small project for trying Storysync from start to finish. Storysync's own tests run against it too.

## Run it

You need Node 22.12 or later, which Storybook asks for, and a Chromium-based browser. The install brings Storybook and `@storybook/addon-mcp`.

```bash
pnpm install
pnpm storybook          # http://localhost:6006, leave it running
# then, in a second terminal, from this directory:
npx storysync snap --storybook http://localhost:6006 --screenshots
```

## What you should see

```text
  ✓ Forms/Button 5/5 variants measured
  Forms/Frozen: variant measured the same for every value; 1 variant planned without it
  ✓ Forms/Frozen 1/1 variants measured

6/6 variants measured across 2 components

  ! Forms/Frozen: all 3 rendered variants measured identically and rendered the same markup. ...
```

**Button** is a normal story that passes its args to the component. By default, `snap` measures each value once, so it renders 5 variants instead of all 12 combinations.

**Frozen is broken on purpose.** Its story has a custom `render` that ignores its args, so every variant looks the same. The measured values look real, but they all describe one state. `snap` notices, warns, and leaves the `variant` prop out. Delete the `render` line in `src/Frozen.stories.tsx` and run it again: the warning goes away and Frozen has 3 variants.

## Check the measurements

```bash
jq '.components[] | select(.name=="Button") | .base.styles
    | {backgroundColor, fontSize, padding, borderRadiusUniform, fontAvailable}' \
  .storysync/snaps/styles.json
```

The values match `src/Button.tsx`: `#2563eb`, `12`, `4` and `8`, `3`. They come from the browser, not from reading the source.

- **No fill is not black.** The outline variant has `"backgroundColor": null`, since its background is transparent.
- **Runs are repeatable.** The same command twice writes the same `styles.json`, byte for byte. The time is in `meta.json` beside it.
- **Fonts are checked.** `"fontAvailable": true` means the browser drew the text in the font the code asks for. Set `fontFamily` in `src/Button.tsx` to a font you don't have, and it turns `false` with a warning. Without that check, a font that never loaded would still be recorded by name.

The components use Inter, installed from npm. The browser can draw it and Figma has it, so both set the text alike. For a system font such as Arial, `snap` measures in the stand-in Figma will use, here Inter, and says so.

## Push it to Figma

[Connect your AI app](https://github.com/brendanciccone/storysync/blob/main/README.md#connect-your-ai-app), run `npx storysync setup --client claude` here, then `/storysync-push <figma-file-key>` in Claude Code. A push with no drift ends with:

```text
Fidelity: 100.0% of elements (26 of 26 verified), 100.0% of properties (338/338)
13 verified, 0 drifted, 0 missing from Figma, across 13 variants
```

That is Button's 12 combinations (3 variants × 2 sizes × 2 disabled states) and one plain Frozen component. Each has two elements: the box and its label. The summary should also say that Frozen's story ignores its args.

To score it again, run `npx storysync verify --plan .storysync/figma/plan.json --strict-measured --strict-age`. It reads the saved responses and never contacts Figma. `--strict-age` fails once the snap is more than 2 hours old.

To check that the score is real, recolor one button's label in Figma, have the agent send the read calls again, and score it. Only that label should be reported. [Test the score](https://github.com/brendanciccone/storysync/blob/main/docs/reference.md#test-the-score) has both tests in full.
