---
name: Landing page
description: Builds a conversion-focused landing page with a hero, proof, features, pricing teaser and a call to action.
when_to_use: The user wants a new landing page, a product launch page, or a redesign of a home page.
---
Build landing pages section by section, top to bottom:

1. **Hero** (`tag="section"`): one `h1` of at most 10 words, a supporting sentence, one primary button and an optional secondary link. Center it, or put text left and an image right on desktop; stack on mobile.
2. **Social proof**: a row of logos (image placeholders with alt text naming the company) or one short testimonial.
3. **Features**: a 3-column Grid on desktop, 2 on tablet, 1 on mobile (`gridColumns={3} tablet:gridColumns={2} mobile:gridColumns={1}`). Each card: an icon, an `h3` and one sentence.
4. **How it works** or a product screenshot, when the brief needs it.
5. **Pricing teaser or FAQ**, then a **final call to action** repeating the primary button.
6. **Footer** (`tag="footer"`) with links.

Layout rules:
- Sections fill the width (`width="fill"`), with padding about 96 px top/bottom on desktop and 56 px on mobile; keep content within `maxWidth={1120}` and center it: the section is a Stack with `align="center"`, its content has `width="fill" maxWidth={1120}`.
- Use one accent color and one neutral text color. Create them with upsert_variables first (group "colors"), then bind them.
- Exactly one `h1` per page; section titles are `h2`.
- Buttons: padding "14 28", radius 8, label `fontWeight={600}`; minimum 44 px tall for tap targets.
- Animate gently: `slide-up` on section content with stagger 80 ms; nothing on the hero headline.
- Finish with get_compile_diagnostics and fix every warning.
