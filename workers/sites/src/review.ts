/**
 * The feedback box on temporary links (P9-3): comment or approve with a name and email. It talks
 * to the app's public review endpoint and has no access to anything else. Its own shadow root
 * keeps the site's styles out.
 */
export const REVIEW_PATH = "/_zerocanvas/review.js";

export const reviewTag = (app: string, key: string): string =>
  `<script defer src="${REVIEW_PATH}" data-app="${app}" data-key="${key}"></script>`;

export const reviewScript = `(() => {
  const { app, key } = document.currentScript.dataset;
  const host = document.createElement("div");
  host.style.cssText = "all:initial;position:fixed;left:12px;bottom:12px;z-index:2147483647";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = \`<style>
*{box-sizing:border-box;font:14px/1.4 system-ui,sans-serif}
button{min-height:44px;padding:0 16px;border-radius:8px;border:1px solid #18181b;background:#18181b;color:#fff;font-weight:500;cursor:pointer}
button.plain{background:#fff;color:#18181b;border-color:#a1a1aa}
button:disabled{opacity:.6;cursor:default}
:focus-visible{outline:2px solid #4f46e5;outline-offset:2px}
form{width:min(320px,calc(100vw - 24px));max-height:calc(100vh - 88px);overflow:auto;margin-bottom:8px;padding:16px;border-radius:12px;border:1px solid #d4d4d8;background:#fff;color:#18181b;box-shadow:0 8px 24px rgb(0 0 0/.15)}
form[hidden]{display:none}
h2{margin:0 0 12px;font-size:16px;font-weight:600}
label{display:block;margin-bottom:12px;font-weight:500}
input,textarea{display:block;width:100%;margin-top:4px;padding:10px 12px;border:1px solid #a1a1aa;border-radius:8px;background:#fff;color:#18181b;font-size:16px}
textarea{min-height:88px;resize:vertical}
p{margin:0 0 12px}p:empty{display:none}p[role=alert]{color:#b91c1c}
.row{display:flex;gap:8px}.row button{flex:1}
</style>
<form id="f" hidden><h2>Your feedback</h2>
<label>Name<input name="name" required maxlength="80" autocomplete="name"></label>
<label>Email<input name="email" type="email" required maxlength="200" autocomplete="email"></label>
<label>Comment on this page<textarea name="comment" maxlength="5000"></textarea></label>
<p role="alert"></p><p role="status"></p>
<div class="row"><button value="comment">Send</button><button class="plain" value="approve">Approve site</button></div></form>
<button id="t" type="button" aria-expanded="false" aria-controls="f">Give feedback</button>\`;
  const $ = (s) => root.querySelector(s);
  const form = $("form");
  const toggle = $("#t");
  const open = (on) => {
    form.hidden = !on;
    toggle.setAttribute("aria-expanded", String(on));
    toggle.textContent = on ? "Close" : "Give feedback";
    (on ? form.elements.name : toggle).focus();
  };
  toggle.addEventListener("click", () => open(form.hidden));
  root.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !form.hidden) open(false);
    // Typing here must not trigger the site's own shortcuts.
    e.stopPropagation();
  });
  try {
    const me = JSON.parse(localStorage.getItem("zerocanvas-review") || "{}");
    form.elements.name.value = me.name || "";
    form.elements.email.value = me.email || "";
  } catch {}
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const approve = e.submitter && e.submitter.value === "approve";
    const name = form.elements.name.value;
    const email = form.elements.email.value;
    const text = form.elements.comment.value.trim();
    const say = (error, done) => {
      $("[role=alert]").textContent = error;
      $("[role=status]").textContent = done;
    };
    if (!approve && !text) {
      say("Write a comment first.", "");
      form.elements.comment.focus();
      return;
    }
    const buttons = form.querySelectorAll("button");
    for (const b of buttons) b.disabled = true;
    say("", "Sending…");
    try {
      const send = (comment) =>
        fetch(app + "/api/review/" + location.hostname.split(".")[0], {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key, name, email, path: location.pathname, comment }),
        }).then(async (res) => {
          if (res.ok) return;
          const body = await res.json().catch(() => null);
          throw new Error((body && body.error && body.error.message) || "");
        });
      if (text) await send(text);
      form.elements.comment.value = "";
      if (approve) await send(null);
      say("", approve ? "Approved. Thank you!" : "Sent. Thank you!");
      try {
        localStorage.setItem("zerocanvas-review", JSON.stringify({ name, email }));
      } catch {}
    } catch (error) {
      say((error instanceof TypeError ? "" : error.message) || "That didn't work. Try again in a minute.", "");
    }
    for (const b of buttons) b.disabled = false;
  });
  document.body.append(host);
})();`;
