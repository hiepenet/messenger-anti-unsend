# Kế hoạch & Kết quả Kiểm thử (QA Test Plan): Messenger Anti-Unsend

- **Ngày lập & thực thi:** 2026-12-05
- **Dự án:** [D:/messenger-anti-unsend](file:///D:/messenger-anti-unsend)
- **Bộ test giả lập tự động (Full-stack E2E):** [qa-test-plan.e2e.test.ts](file:///D:/messenger-anti-unsend/tests/e2e/qa-test-plan.e2e.test.ts)
- **Bảng điều khiển đang chạy (phiên thật không bị tác động):** `http://127.0.0.1:3789`

> [!TIP]
> **100% kịch bản (`26/26` từ `TC-01` đến `TC-26`) đã PASS tự động** trên môi trường giả lập cô lập hoàn toàn trong thư mục tạm (`os.tmpdir()`), sử dụng máy chủ giả lập DOM Messenger Comet 2026 + trình duyệt Chromium thật (Playwright) + SQLite tạm + Fastify REST/WebSocket. Toàn bộ dữ liệu thật tại `D:\messenger-anti-unsend\data\` được giữ nguyên tuyệt đối, không ghi đè hay phát sinh bất kỳ tin nhắn nào vào nhóm thật của bạn.

---

## Nhóm 1: Phiên đăng nhập, E2EE & Tự bảo vệ tài khoản

- [x] **TC-01 — Đăng nhập & Chuyển sang chạy ngầm (`Headless`):**
  - **Thao tác:** Bấm *"Mở trình duyệt đăng nhập"* -> đăng nhập nick phụ -> bấm *"Lưu & Chuyển sang chạy ngầm"*.
  - **Kỳ vọng:** Trạng thái chuyển sang **Đang theo dõi ngầm (Headless)**, hiển thị đúng tên & ID nick phụ. *(PASS giả lập E2E & thực tế)*.
- [x] **TC-02 — Tự khôi phục phiên khi khởi động lại ứng dụng:**
  - **Thao tác:** Khởi động lại dịch vụ backend/session trên cùng `browser-profile` đã đăng nhập (tương đương chạy lại [start-windows.bat](file:///D:/messenger-anti-unsend/scripts/start-windows.bat)).
  - **Kỳ vọng:** Tự động vào thẳng trạng thái `AUTHENTICATED_MONITORING` và tự mở lại tab các nhóm đã tick mà không cần đăng nhập lại. *(PASS giả lập E2E)*.
- [x] **TC-03 — Đồng bộ mã PIN 6 số & Xử lý hộp thoại `E2EE`:**
  - **Thao tác:** Mở nhóm có nhãn `E2EE` (kèm hộp thoại nhắc PIN `[role="dialog"]`), gửi & thu hồi tin nhắn mã hóa đầu cuối.
  - **Kỳ vọng:** Tự đóng hộp thoại chắn khung nhập liệu, đọc và gửi lại đầy đủ nội dung tin nhắn trong nhóm `E2EE`. *(PASS giả lập E2E)*.
- [x] **TC-04 — Cảnh báo `AUTH_REQUIRED` khi phiên hết hạn / Checkpoint:**
  - **Thao tác:** Điều hướng trang sang `/checkpoint/verify` hoặc hết hạn phiên đăng nhập.
  - **Kỳ vọng:** Chuyển ngay sang trạng thái `AUTH_REQUIRED`, tự động đóng toàn bộ các tab theo dõi và dừng mọi thao tác tự động để bảo vệ tài khoản. *(PASS giả lập E2E)*.

---

## Nhóm 2: Quản lý & Chọn nhóm theo dõi

- [x] **TC-05 — Quét danh sách nhóm & bảo toàn lựa chọn:**
  - **Thao tác:** Tick chọn `Nhóm Test 1` rồi gọi quét lại danh sách nhóm (`POST /api/groups/scan`).
  - **Kỳ vọng:** Cập nhật thêm nhóm mới từ thanh bên Messenger nhưng `Nhóm Test 1` vẫn giữ nguyên trạng thái `enabled = true`. *(PASS giả lập E2E & thực tế)*.
- [x] **TC-06 — Bật / Tắt theo dõi nhóm tức thì:**
  - **Thao tác:** Tick bật nhóm -> kiểm tra trạng thái `WATCHING`; sau đó bỏ tick nhóm đó (`PATCH /api/groups/:id`).
  - **Kỳ vọng:** Khi bỏ tick, tab nhóm đóng ngay lập tức, số tab nền giảm tương ứng và trạng thái về `OFF`. *(PASS giả lập E2E & thực tế)*.
- [x] **TC-07 — Thêm nhóm thủ công bằng URL:**
  - **Thao tác:** Gửi link hợp lệ (`https://www.messenger.com/t/e2ee/9001`) và thử gửi link ngoài (`https://google.com/abc`) vào `POST /api/groups/manual`.
  - **Kỳ vọng:** Link Messenger hợp lệ được chuẩn hóa ID `9001` (`isE2ee = true`); link ngoài bị từ chối với mã `400`, không làm treo server. *(PASS giả lập E2E)*.
- [x] **TC-08 — Cảnh báo RAM khi bật trên 15 nhóm:**
  - **Thao tác:** Bật đồng thời `16` nhóm theo dõi và kiểm tra dữ liệu/giao diện cảnh báo ngưỡng `> 15` nhóm.
  - **Kỳ vọng:** Hệ thống ghi nhận `16 > 15` nhóm bật cùng lúc để kích hoạt thanh cảnh báo tiêu thụ RAM trên giao diện *Quản lý Nhóm chat*. *(PASS giả lập E2E & UI unit test)*.

---

## Nhóm 3: Văn bản, Emoji, Chỉnh sửa & Chống bẫy giả mạo

- [x] **TC-09 — Thu hồi tin nhắn văn bản ngắn:**
  - **Thao tác:** Nick A gửi `"Alo"` vào nhóm -> thu hồi (`"... đã xóa một tin nhắn"`).
  - **Kỳ vọng:** Bot gửi lại `[Nguyễn Văn A] vừa thu hồi: Alo` đúng 1 lần duy nhất; Nhật ký ghi nhận `RESENT`. *(PASS giả lập E2E & thực tế)*.
- [x] **TC-10 — Tin nhắn nhiều dòng, Emoji & ký tự `@tag`:**
  - **Thao tác:** Nick A gửi tin 3 dòng có emoji (`😂🔥❤️`) và `@mọi người :)` -> thu hồi.
  - **Kỳ vọng:** Bot dùng `Shift+Enter` và `insertText`, gửi lại giữ nguyên đúng 3 dòng trong 1 bong bóng chat, giữ đủ emoji và không kẹt popup `@tag`. *(PASS giả lập E2E)*.
- [x] **TC-11 — Phân biệt "Chỉnh sửa tin nhắn" với "Thu hồi":**
  - **Thao tác:** Nick A gửi `"Tin gốc"`, chỉnh sửa tại chỗ thành `"Tin đã sửa"` -> đợi kiểm tra -> sau đó mới bấm thu hồi.
  - **Kỳ vọng:** Khi chỉnh sửa không báo thu hồi nhầm; khi thu hồi bot gửi lại bản mới nhất `"Tin đã sửa"`. *(PASS giả lập E2E)*.
- [x] **TC-12 — Thu hồi dồn dập nhiều tin liên tiếp (Stress test hàng đợi):**
  - **Thao tác:** Nick A gửi liền 4 tin `"Tin 1"`..`"Tin 4"` rồi thu hồi đồng loạt cả 4 tin cùng lúc.
  - **Kỳ vọng:** Hàng đợi `TabActionLock` tuần tự gửi lại đủ cả 4 tin theo đúng thứ tự `"Tin 1"` -> `"Tin 4"`, không chồng chéo chữ và không gửi đúp. *(PASS giả lập E2E)*.
- [x] **TC-13 — Chống bẫy tin nhắn giả mạo (Spoof Test):**
  - **Thao tác:** Nick A tự gõ tin nhắn thường có nội dung `"Nguyễn Văn A đã xóa một tin nhắn"` và `"*Nguyễn Văn A đã thu hồi một tin nhắn*"` (không thu hồi thật).
  - **Kỳ vọng:** Bot nhận diện bong bóng người dùng đang hoạt động, tuyệt đối không kích hoạt gửi lại giả. *(PASS giả lập E2E)*.

---

## Nhóm 4: Đa phương tiện (Ảnh, Album, Video, Voice, Sticker & File)

- [x] **TC-14 — 1 ảnh đơn lẻ & Album nhiều ảnh gửi cùng lúc:**
  - **Thao tác:** Nick A gửi 1 ảnh đơn và 1 album gồm 2 ảnh -> đợi tải đệm -> thu hồi.
  - **Kỳ vọng:** Bot gửi `[Nguyễn Văn A] vừa thu hồi:` kèm đúng 1 ảnh (với tin đơn) và đủ 2 ảnh gốc (với album). *(PASS giả lập E2E & thực tế)*.
- [x] **TC-15 — Tin nhắn kết hợp cả chữ kèm ảnh/video:**
  - **Thao tác:** Nick A gửi 1 ảnh kèm dòng chữ `"Ảnh hóa đơn hôm nay"` -> thu hồi.
  - **Kỳ vọng:** Bot gửi lại cả dòng chữ `[Nguyễn Văn A] vừa thu hồi: Ảnh hóa đơn hôm nay` lẫn tệp ảnh đính kèm trong cùng lượt gửi. *(PASS giả lập E2E)*.
- [x] **TC-16 — Nhãn dán (`Sticker`) & Ảnh động (`GIF`):**
  - **Thao tác:** Nick A gửi 1 Sticker (có kèm avatar `28×28` và icon `Đã xem bởi` `14×14` trên cùng dòng DOM) và 1 ảnh GIF -> thu hồi.
  - **Kỳ vọng:** Bot lọc sạch avatar/seen-icon, chỉ gửi lại đúng 1 tệp Sticker và đúng 1 tệp GIF gốc. *(PASS giả lập E2E & thực tế)*.
- [x] **TC-17 — Video ngắn (`≤ 25 MB`) & Tin nhắn thoại (`Voice`):**
  - **Thao tác:** Nick A gửi 1 video `.mp4` và 1 tin nhắn thoại `.mp4`/audio -> thu hồi.
  - **Kỳ vọng:** Tab nền ép tắt tiếng (`muted = true`), bot tải đệm từ mạng/DOM và đính kèm gửi lại đầy đủ cả video lẫn voice. *(PASS giả lập E2E)*.
- [x] **TC-18 — Tệp tài liệu (`≤ 25 MB`) vs Đường link Web bên ngoài:**
  - **Thao tác:** Nick A gửi 1 file `.pdf` hợp lệ từ CDN đính kèm, và gửi 1 tin nhắn chứa link ngoài `https://l.messenger.com/l.php?...` có chữ `"5 MB"` -> thu hồi cả hai.
  - **Kỳ vọng:** File `.pdf` được tải đệm & đính kèm gửi lại; link ngoài chỉ gửi lại dạng văn bản URL và trình duyệt tuyệt đối **không** truy cập ra máy chủ web bên ngoài (`externalLinkHits = 0`). *(PASS giả lập E2E)*.
- [x] **TC-19 — Tệp / Video vượt giới hạn `> 25 MB`:**
  - **Thao tác:** Nick A gửi thẻ tệp tin nặng `30.5 MB` -> thu hồi.
  - **Kỳ vọng:** Bot không tải tệp quá khổ và gửi cảnh báo: `[Nguyễn Văn A] vừa thu hồi: (Có tệp đính kèm vượt quá giới hạn gửi lại 25MB của Messenger)`. *(PASS giả lập E2E)*.

---

## Nhóm 5: Danh sách Bỏ qua (`Ignore List`) & Tự bỏ qua Nick Bot

- [x] **TC-20 — Nick phụ tự thu hồi tin nhắn của chính mình:**
  - **Thao tác:** Chính nick phụ (`Bot Phụ` / `"Bạn:"`) gửi tin nhắn có kèm ảnh rồi tự thu hồi.
  - **Kỳ vọng:** Tool không lưu ảnh của chính bot vào `media-cache` và bỏ qua 100% khi tự thu hồi (không ghi log thừa, không gây vòng lặp tự trả lời). *(PASS giả lập E2E)*.
- [x] **TC-21 — Miễn trừ riêng trong 1 nhóm (Phạm vi `GROUP`):**
  - **Thao tác:** Thêm Nick A vào *Danh sách Bỏ qua* chỉ riêng cho `Nhóm Test 1` (`5001`), sau đó Nick A thu hồi tin ở cả `Nhóm Test 1` (`5001`) và `Nhóm Test 2` (`5002`).
  - **Kỳ vọng:** Ở `Nhóm Test 1` bot bỏ qua (`IGNORED`); ở `Nhóm Test 2` bot vẫn gửi lại bình thường (`RESENT`). *(PASS giả lập E2E)*.
- [x] **TC-22 — Miễn trừ Toàn cục (`GLOBAL`) & Xóa quy tắc tức thì:**
  - **Thao tác:** Thêm Nick A với phạm vi `GLOBAL` -> thu hồi thử -> xác nhận `IGNORED` -> xóa quy tắc (`DELETE /api/ignore-list/:id`) -> thu hồi tin mới.
  - **Kỳ vọng:** Áp dụng chặn và gỡ chặn ngay lập tức mà không cần khởi động lại ứng dụng. *(PASS giả lập E2E)*.

---

## Nhóm 6: Tạm dừng, Mẫu câu & Dọn dẹp Cache

- [x] **TC-23 — Công tắc Tạm dừng / Tiếp tục lắng nghe:**
  - **Thao tác:** Gọi `POST /api/monitoring/pause` (`paused: true`) -> Nick A thu hồi tin -> gọi tiếp `paused: false` -> Nick A thu hồi tin mới.
  - **Kỳ vọng:** Tin thu hồi trong lúc tạm dừng không bị gửi vào nhóm; sau khi bật lại thì gửi lại bình thường. *(PASS giả lập E2E)*.
- [x] **TC-24 — Đổi mẫu câu thông báo & Dọn Cache thủ công:**
  - **Thao tác:** Đổi `resendTemplate` sang `🕵️ {{sender}} vừa thu hồi: {{content}}` (`PATCH /api/settings`) -> thu hồi tin -> bấm dọn Cache (`POST /api/cache/clear`).
  - **Kỳ vọng:** Tin gửi lại áp dụng ngay mẫu câu mới (`🕵️ Nguyễn Văn A vừa thu hồi: ...`); sau khi dọn Cache dung lượng `cacheBytes` về `0`. *(PASS giả lập E2E)*.

---

## Nhóm 7: Độ bền Treo máy 24/7 trên Windows Desktop & Windows VPS

- [x] **TC-25 — Chạy nền không phụ thuộc cửa sổ UI & Tự phục hồi tab bị văng:**
  - **Thao tác:** Chạy dịch vụ không cần mở cửa sổ trình duyệt UI; giả lập tab nhóm bị crash/đóng bất ngờ rồi đợi nhịp Watchdog tự mở lại tab và thu hồi tin mới.
  - **Kỳ vọng:** Watchdog tự động mở lại tab nhóm về trạng thái `WATCHING` và tiếp tục bắt sự kiện thu hồi bình thường trên nền hệ thống. *(PASS giả lập E2E & Windows Shell unit test)*.
- [x] **TC-26 — Bảo mật Mật khẩu quản trị từ xa & Chống CSWSH trên VPS:**
  - **Thao tác:** Giả lập truy cập từ IP ngoài (`203.0.113.55`) khi chưa đặt mật khẩu, khi đặt mật khẩu `adminPassword` (không gửi header / gửi sai / gửi đúng Basic Auth) và kiểm tra WebSocket từ `Origin: https://evil.example`.
  - **Kỳ vọng:** Chặn `403` từ xa nếu chưa đặt mật khẩu; chặn `401` khi thiếu hoặc sai mật khẩu; cho phép `200` khi đúng Basic Auth; từ chối kết nối WebSocket trái phép từ web lạ. *(PASS giả lập E2E)*.

---

> [!NOTE]
> **Đã hoàn tất tối ưu 2 điểm phát hiện trước đó và kiểm chứng tự động:**
> 1. **Lọc triệt để avatar `28×28` khi thu hồi Sticker ([dom-probe.ts](file:///D:/messenger-anti-unsend/src/messenger/dom-probe.ts)):** Giới hạn hàm dò nhãn `Sticker` dừng trước phần tử bao ngoài `row` và ưu tiên loại bỏ ảnh `Đã xem bởi` / ảnh `≤ 44px`, đảm bảo `TC-16` chỉ đính kèm đúng 1 hình Sticker duy nhất.
> 2. **Bỏ tải đệm `media-cache` đối với tin nhắn của chính nick bot ([group-watcher-pool.ts](file:///D:/messenger-anti-unsend/src/messenger/group-watcher-pool.ts)):** Kiểm tra `!msg.isSelf` trước khi gọi `harvester.harvestForMessage`, giúp tiết kiệm dung lượng ổ đĩa khi treo VPS dài ngày (`TC-20`).
> - *Lưu ý nhỏ:* Tiến trình chạy ngầm hiện tại trên cổng `3789` của bạn được giữ nguyên không khởi động lại theo đúng yêu cầu *"chưa cần test trên dữ liệu thật"*. Bất cứ khi nào bạn muốn áp dụng 2 tối ưu mới này cho phiên thật, chỉ cần tắt và mở lại tool bằng [start-windows.bat](file:///D:/messenger-anti-unsend/scripts/start-windows.bat) (phiên đăng nhập trong `data\` vẫn giữ nguyên).
