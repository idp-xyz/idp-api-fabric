// What a page says that did not get to start. The modules cannot say it: when
// one of them is not fetched, none of them runs.
const waiting = document.getElementById("boot");

function say(words) {
  if (!waiting.isConnected) return;
  waiting.textContent = words;
  const again = document.createElement("button");
  again.type = "button";
  again.textContent = "重新加载";
  again.addEventListener("click", () => location.reload());
  waiting.after(again);
}

// The error of a script is not passed up, so it is caught on the way down.
let failed = false;
addEventListener("error", event => {
  if (failed || !(event.target instanceof HTMLScriptElement)) return;
  failed = true;
  waiting.className = "notice error";
  say("页面没有加载完整，可能是网络断了一下。");
}, true);

setTimeout(() => {
  if (!failed) say("还在验证登录，比平时慢。可以再等等，或重新加载。");
}, 10000);
