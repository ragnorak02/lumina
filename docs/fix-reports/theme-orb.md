# Theme orb — merged day/night toggle

## Summary
The two-face flip orb (separate day and night faces turned with rotateY) is now a single orb that always shows both halves. The disc is split diagonally into a day half (light-blue sky, orange sun) and a night half (navy sky, yellow crescent moon, stars). The current mode's half sits upper-left. Clicking rotates the whole disc 180° in 0.5 s, which swaps the halves. Size (54px, or 46px at <=2000px viewport), role=switch, aria-checked, aria-label and the tooltip are unchanged. Tested in Chrome on a private server (port 3202): no console errors, click/Enter/Space all toggle, and the header row height is unchanged (72.2px).

## Design interpretation (please confirm or adjust)
- **One disc, diagonal split.** Day triangle is top-left / night triangle is bottom-right in the SVG's own coordinates. A thin white terminator line marks the split.
- **Active half = upper-left.** Light mode: disc at 0°, so the sun is upper-left. Dark mode: disc at 180°, so the moon is upper-left. Because the whole disc rotates, the inactive icon is shown upside-down in the lower-right. For the sun and a crescent this looks natural.
- **Emphasis.** The active icon is scaled to 1.08 and fully opaque. The inactive icon is scaled to 0.82 at about 0.55–0.6 opacity. In dark mode the day sky is also dimmed (brightness 0.72). In light mode the night sky is at 0.88 opacity.
- **Lighting.** A non-rotating gloss highlight (upper-left) and an inset bottom shadow keep the light coming from the top whatever the rotation. A 1.5px white rim separates the orb from both header gradients.
- **Motion.** The disc uses `transform: rotate(180deg)` with a 0.5 s ease, and the icon scale/opacity cross-fades. `prefers-reduced-motion: reduce` turns all of these transitions off, so the swap is instant.
- Possible tweaks if wanted: a vertical split instead of a diagonal one, always-upright icons (counter-rotation), or a spin direction that always goes clockwise.

## Changes made
- `lumina dashboard.html`: the `#btn-theme` button markup only. `.theme-orb-inner` and `.theme-face.day/.night` were replaced with one inline `<svg class="theme-orb-disc">` (clipPath, sky gradients, sun glow, moon mask; groups `.orb-sun`, `.orb-moon`, polygons `.orb-half-day`, `.orb-half-night`, `.orb-divider`) plus `<span class="theme-orb-gloss">`. An initial `title` was added. role/aria-checked/aria-label are unchanged.
- `css/lumina-theme.css`: the old `.theme-orb` / `.theme-orb-inner` / `.theme-face*` rules were replaced by a marked section "Theme orb (merged day/night)" ... "end theme orb". The existing `@media (max-width: 2000px)` 46px size rule was left as it was and still applies.
- `js/core/shell.js`: **no change needed.** `syncThemeButton()` already sets aria-checked and title, and the new CSS keys off `[aria-checked="true"]`.

## Screenshots
- Light theme: `C:\Users\nick\AppData\Local\Temp\claude-chrome-screenshots-1iY6XD\screenshot-1794590368471-0.png`
- Dark theme: `C:\Users\nick\AppData\Local\Temp\claude-chrome-screenshots-1iY6XD\screenshot-1794590381842-2.png`
(These are temp files. Copy them somewhere else if you want to keep them.)

## How to verify
1. Run `LUMINA_PORT=3202 node server.js` in Z:\Development\lumina and open `http://127.0.0.1:3202/lumina%20dashboard.html`.
2. In DevTools:
   ```js
   Lumina.theme.set('light');
   const b = document.getElementById('btn-theme'), d = b.querySelector('.theme-orb-disc');
   [b.getAttribute('aria-checked'), getComputedStyle(d).transform, b.getBoundingClientRect().width]
   // EXPECTED: ["false", "matrix(1, 0, 0, 1, 0, 0)", 54]  (46 when the viewport is <=2000px)
   b.click(); await new Promise(r => setTimeout(r, 700));
   [Lumina.theme.get(), b.getAttribute('aria-checked'), getComputedStyle(d).transform, b.title]
   // EXPECTED: ["dark", "true", "matrix(-1, 0, 0, -1, 0, 0)", "Dark mode (click for light mode)"]
   getComputedStyle(d).transitionDuration   // EXPECTED: "0.5s"
   document.querySelectorAll('.shell-row').length + ' / ' + document.querySelector('.shell-row').getBoundingClientRect().height
   // EXPECTED: "1 / 72.21..." (same height as before the change)
   ```
3. Keyboard: run `b.focus()`, then press Enter and then Space. EXPECTED: each key press flips aria-checked, and a focus ring (accent color) shows on focus-visible.
4. Reduced motion: DevTools > Rendering > "Emulate CSS prefers-reduced-motion: reduce". EXPECTED: `getComputedStyle(d).transitionDuration === "0s"` and the toggle swaps instantly.
5. Visual: in light mode the sun is upper-left and large, and the moon is lower-right, small and dim. In dark mode the moon is upper-left and large, and the sun is lower-right, dimmed. No console errors.

## Not done / risks
- The SVG uses fixed ids (`orb-clip`, `orb-day-sky`, `orb-night-sky`, `orb-sun-glow`, `orb-moon-cut`). A second copy of this markup on the page would cause id collisions.
- Orb colours are hardcoded hex. This is illustration content, as it was in the old faces, not theme tokens.
- The Electron app was not checked. The reduced-motion check confirmed the CSS rule exists but did not emulate the media feature in the browser.
- Nothing was committed.
