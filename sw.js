// 상담 신청 휴대폰 알림만 받는 파일. 관리자가 '알림 켜기'를 누른 기기에만 등록됨.
// 페이지를 저장하거나 가로채지 않으므로(fetch 없음) 홈페이지 화면에는 영향이 없음.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data.json(); } catch {}
  const opt = { body: d.body || "관리자 화면에서 확인해 주세요.", icon: "/icon-192.png", lang: "ko" };
  if (d.tag) { opt.tag = d.tag; opt.renotify = true; }
  e.waitUntil(Promise.all([
    self.registration.showNotification(d.title || "열매국어학원 홈페이지", opt),
    // 관리자 화면이 이미 열려 있으면 상담 목록을 새로 불러오게 함
    pages().then((list) => list.forEach((c) => c.postMessage({ type: "consult-push" }))),
  ]));
});

function pages() {
  return self.clients.matchAll({ type: "window", includeUncontrolled: true })
    .then((list) => list.filter((c) => ["/", "/index.html"].includes(new URL(c.url).pathname)));
}

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(pages().then((list) => {
    if (!list.length) return self.clients.openWindow("/#admin");
    list[0].postMessage({ type: "open-admin" });
    return list[0].focus().catch(() => self.clients.openWindow("/#admin"));
  }));
});
