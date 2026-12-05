# Thiết kế Hệ thống: Công cụ Chống Thu Hồi Tin Nhắn Nhóm Messenger (Messenger Anti-Unsend)

- **Ngày tạo:** 2026-12-05
- **Thư mục dự án:** `D:\messenger-anti-unsend`
- **Trạng thái:** Chờ người dùng phê duyệt (Pending Approval)
- **Quy mô công việc:** Dự án độc lập hoàn chỉnh (Full Project)

> [!IMPORTANT]
> Hệ thống được thiết kế chuyên biệt cho **Windows Desktop (Windows 10/11)** và **Windows VPS (vận hành 24/7 qua Remote Desktop)**, sử dụng nhân trình duyệt Chromium thật (Playwright Persistent Profile) để tối đa hóa độ an toàn cho tài khoản phụ và hỗ trợ đầy đủ các cuộc trò chuyện có mã hóa đầu cuối (E2EE).

---

## 1. Mục đích & Lý do (Intent & Why)

Người dùng cần một ứng dụng chạy trên **Windows Desktop** và có thể treo ngầm 24/7 trên **Windows VPS**, đăng nhập **1 tài khoản Facebook phụ** để lắng nghe các nhóm chat được chỉ định trên Facebook Messenger. Khi có thành viên trong nhóm theo dõi thu hồi tin nhắn (văn bản, hình ảnh, video, GIF, sticker, tin nhắn thoại, tệp đính kèm), tài khoản phụ tự động gửi lại nội dung vừa bị thu hồi vào đúng nhóm đó theo mẫu `"[Tên A] vừa thu hồi: <nội dung>"`, đồng thời tự động bỏ qua những người nằm trong **Danh sách bỏ qua (Ignore List)** đã cài đặt.

---

## 2. Mục tiêu, Ngoài phạm vi & Điều tuyệt đối tránh

### 2.1. Mục tiêu (Goals)
- **Quản lý phiên đăng nhập bền vững trên Windows / Windows VPS:** Đăng nhập 1 tài khoản phụ trực tiếp trên cửa sổ Chromium thật ở lần đầu tiên (hỗ trợ xác thực 2FA và nhập mã PIN 6 số đồng bộ tin nhắn E2EE), sau đó chuyển sang chạy ẩn (`headless: true`) bền vững ngay cả khi ngắt kết nối cửa sổ Remote Desktop (Disconnect RDP).
- **Chọn nhóm theo dõi trực quan:** Tự động lấy danh sách các nhóm chat mà nick phụ đang tham gia, hỗ trợ tìm kiếm và tick chọn (checkbox) bật/tắt theo dõi từng nhóm.
- **Lưu đệm trước (Pre-cache) đa phương tiện:** Ngay khi tin nhắn mới xuất hiện trong nhóm đang theo dõi, lưu tức thì nội dung chữ (kèm emoji) và tải tệp đính kèm (ảnh, video, GIF, sticker, voice/audio, file ≤ 25 MB) về ổ đĩa cục bộ trước khi liên kết gốc bị hủy do thu hồi.
- **Phát hiện thu hồi & Gửi lại chuẩn xác:** Nhận diện sự kiện thu hồi thật và tự động gửi lại vào nhóm theo mẫu `"[Tên A] vừa thu hồi: <nội dung>"` kèm toàn bộ tệp media gốc.
- **Danh sách bỏ qua (Ignore List):** Mặc định bỏ qua thao tác thu hồi của chính nick phụ; cho phép thêm/xóa danh sách người được miễn trừ (áp dụng toàn cục hoặc theo từng nhóm).
- **Tự động dọn dẹp bộ nhớ đệm:** Xóa tin nhắn và tệp media tạm quá hạn thời gian (TTL) hoặc vượt ngưỡng dung lượng để treo VPS dài ngày không đầy ổ cứng.

### 2.2. Ngoài phạm vi (Non-Goals)
- Không quản lý đồng thời nhiều tài khoản Facebook trên cùng một tiến trình chạy (1 instance = 1 nick phụ).
- Không khôi phục được tin nhắn gửi và bị thu hồi trước thời điểm bật theo dõi nhóm, hoặc khi công cụ đang tắt.
- Không triển khai trên Linux VPS không giao diện đồ họa (đã chốt hạ tầng mục tiêu là Windows Desktop & Windows VPS).
- Không bao gồm các tính năng chatbot giải trí hay tự động trả lời hội thoại ngoài nghiệp vụ chống thu hồi.

### 2.3. Điều tuyệt đối tránh (Anti-Goals)
- **Làm khóa (checkpoint/ban) tài khoản phụ:** Không dùng thư viện giả mạo gói tin MQTT không chính thức; không gửi tin dồn dập thiếu hàng đợi điều tiết.
- **Vòng lặp vô hạn hoặc gửi trùng:** Không bao giờ bắt lại sự kiện thu hồi của chính nick phụ và không bao giờ gửi lại quá 1 lần cho cùng một tin nhắn.
- **Làm đầy ổ cứng VPS/máy cá nhân:** Không lưu vĩnh viễn tệp video/ảnh tạm không có giới hạn TTL và dung lượng.
- **Tự động giải CAPTCHA / vượt xác minh bảo mật:** Nếu Facebook yêu cầu xác minh bảo mật hoặc CAPTCHA, công cụ lập tức dừng thao tác tự động, báo cảnh báo trên giao diện và chờ người dùng mở cửa sổ trình duyệt thật để tự xác nhận thủ công.

---

## 3. Ràng buộc Kỹ thuật & Nền tảng (Constraints)

1. **Đặc thù giao diện Messenger Web (`messenger.com`):**
   - Messenger sử dụng React với class CSS rút gọn ngẫu nhiên và khung soạn thảo **Lexical** (`contenteditable="true"`). Bộ chọn phần tử bắt buộc dựa trên ngữ nghĩa (`role="main"`, `role="row"`, `role="textbox"`, `aria-label`) và thao tác bàn phím/clipboard chuẩn của Playwright.
2. **Cơ chế mã hóa phiên của Chromium trên Windows (DPAPI):**
   - Chromium mã hóa Cookie và khóa IndexedDB E2EE gắn liền với máy Windows hiện tại (Windows DPAPI). Do đó, khi triển khai trên một Windows VPS mới, người dùng mở Remote Desktop vào VPS và đăng nhập nick phụ 1 lần trực tiếp trên VPS (thay vì chép thư mục profile thô từ máy khác sang).
3. **Danh sách tin nhắn ảo hóa (Virtualized DOM):**
   - Messenger chỉ giữ khoảng 25–40 tin nhắn gần nhất trên DOM ở đáy cuộc trò chuyện. Công cụ luôn neo thanh cuộn ở cuối khung chat, đảm bảo bắt chính xác các vụ thu hồi trong vùng tin nhắn gần nhất này.
4. **Giới hạn tệp tải lên của Messenger Web (25 MB):**
   - Messenger Web giới hạn tệp gửi lên tối đa **25 MB / tệp**. Các video/file lớn hơn 25 MB sẽ được ghi nhận cờ quá dung lượng và gửi thông báo văn bản thay vì đính kèm tệp gây treo khung nhập liệu.
5. **Mức tiêu thụ RAM theo số tab nền:**
   - Nhân Chromium nền chiếm ~250–300 MB RAM và mỗi nhóm bật theo dõi mở 1 tab nền chiếm ~80–120 MB RAM (khuyến nghị tối ưu từ **1–15 nhóm đồng thời**, có cảnh báo trên UI nếu bật vượt ngưỡng).

---

## 4. Các Phương án Đã Cân nhắc (Approaches)

| Phương án | Cơ chế cốt lõi | Ưu điểm | Nhược điểm / Đánh đổi | Quyết định |
| :--- | :--- | :--- | :--- | :--- |
| **Phương án 1 (Đã chọn)** | **Node.js + Playwright điều khiển Chromium thật (Persistent Profile, mỗi nhóm tick chọn = 1 tab nền) + Giao diện Desktop/Web nội bộ** | An toàn nhất cho nick phụ (ít bị checkpoint trên cả PC lẫn Windows VPS); trình duyệt tự giải mã E2EE; tải và đính kèm lại ảnh/video/voice ổn định. | Tốn RAM tuyến tính theo số nhóm mở tab nền (~80–120 MB/nhóm), tối ưu cho ≤ 15 nhóm cùng lúc. | **Được chọn** vì độ bền tài khoản và khả năng khôi phục đa phương tiện. |
| **Phương án 2** | **Thư viện Giao thức MQTT không chính thức (`ws3-fca` dùng cookie `appState`)** | Rất nhẹ (~50–80 MB RAM cho nhiều nhóm), phản hồi tức thì. | Rủi ro checkpoint cao trên IP VPS; dễ lỗi với nhóm mã hóa Lightspeed/E2EE mới; phụ thuộc thư viện bên thứ ba. | Loại bỏ. |
| **Phương án 3** | **1 Tab Playwright duy nhất + Đọc luồng WebSocket/IndexedDB nội bộ** | Đỡ tốn RAM hơn khi mở trên 20 nhóm mà vẫn dùng trình duyệt thật. | Gói dữ liệu nhị phân Lightspeed của Meta bị làm rối và đổi liên tục, khó bóc tách tệp media gốc ổn định. | Loại bỏ. |

---

## 5. Kiến trúc Chi tiết Hệ thống (Phương án 1)

### 5.1. Ngăn xếp Công nghệ & Đóng gói trên Windows
- **Core Backend:** **Node.js (v20 LTS+) + TypeScript**, sử dụng `Fastify` + WebSocket (`ws`) để đồng bộ trạng thái thời gian thực với giao diện.
- **Browser Automation:** **Playwright (`playwright`)** điều khiển Chromium với thư mục dữ liệu cố định `D:\messenger-anti-unsend\data\browser-profile`.
- **Cơ sở dữ liệu & Bộ nhớ đệm:** **SQLite (`better-sqlite3`)** tại `D:\messenger-anti-unsend\data\app.db` kết hợp thư mục lưu media tạm `D:\messenger-anti-unsend\data\media-cache\`.
- **Giao diện Desktop & Chạy ngầm Windows / Windows VPS:**
  - Giao diện điều khiển viết bằng **React + Vite + Tailwind CSS** (build tĩnh phục vụ qua cổng nội bộ `http://127.0.0.1:<PORT>`).
  - Tích hợp **Windows Desktop Shell & System Tray**: Mở cửa sổ ứng dụng gọn gàng (App Mode Window), khi nhấn đóng cửa sổ sẽ thu nhỏ xuống khay hệ thống (System Tray) để chạy ngầm liên tục. Trên Windows VPS, khi tắt cửa sổ Remote Desktop (Disconnect), tiến trình nền và Chromium `headless` vẫn hoạt động bình thường 24/7; đồng thời hỗ trợ tùy chọn bật mật khẩu quản trị nếu người dùng muốn mở nhanh giao diện điều khiển từ trình duyệt máy cá nhân qua IP VPS.

### 5.2. Sơ đồ Kiến trúc Luồng Dữ liệu

```mermaid
flowchart TD
    UI["Giao diện Điều khiển (Windows App Window / System Tray / Web UI)"] <-->|REST API + WebSocket| Core["Node.js Core Engine"]
    Core <--> DB[("SQLite DB + Media Cache (./data/)")]
    Core --> SM["SessionManager (Playwright Persistent Chromium)"]
    SM --> CoordTab["Tab Điều phối (Quét danh sách nhóm & kiểm tra phiên)"]
    SM --> Pool["GroupWatcherPool (Mỗi nhóm tick chọn = 1 Tab nền tắt tiếng)"]
    Pool --> Obs["MessageInterceptor + MediaHarvester"]
    Obs -->|Lưu chữ + Tải sẵn ảnh, video, voice, file| DB
    Obs -->|Phát hiện thông báo Thu hồi| Filter["IgnoreFilter (Bỏ qua nick bot & Ignore List)"]
    Filter -->|Hợp lệ cần gửi lại| Queue["ResendQueue + TabActionLock"]
    Queue -->|Nhập text + setInputFiles| Pool
```

### 5.3. Thiết kế Chi tiết 7 Module Cốt lõi

#### 1) `SessionManager` (Quản lý phiên đăng nhập & Sức khỏe trình duyệt)
- **Chế độ Đăng nhập trực quan (`Login Mode - headed`):**
  - Khi người dùng bấm *"Mở trình duyệt đăng nhập"* (trên máy cá nhân hoặc trong màn hình Remote Desktop của Windows VPS), công cụ đóng phiên chạy ẩn hiện tại (nếu có) và mở cửa sổ Chromium hiển thị trực tiếp trang `https://www.messenger.com/`.
  - Người dùng đăng nhập nick phụ, nhập mã 2FA và mã PIN 6 số đồng bộ tin nhắn E2EE nếu được hỏi.
  - Sau khi phát hiện vào giao diện chat thành công, công cụ lưu lại thông tin định danh của nick phụ (`botName`, `botSenderKey`) và cho phép bấm *"Lưu & Chuyển sang chạy ngầm"*.
- **Chế độ Chạy ngầm (`Monitoring Mode - headless`):**
  - Khởi chạy lại `launchPersistentContext` ở chế độ `headless: true`, cố định `locale: 'vi-VN'` (có hỗ trợ dự phòng chuỗi Tiếng Anh).
  - Giám sát chuyển hướng trang: nếu bất kỳ lúc nào bị văng về `/login` hoặc `/checkpoint`, dừng ngay các luồng gửi tin, chuyển trạng thái sang `AUTH_REQUIRED` và hiển thị cảnh báo đỏ trên giao diện/System Tray.

#### 2) `GroupDiscoveryService` (Quét & Quản lý danh sách nhóm)
- Dùng 1 tab điều phối mở danh sách hội thoại Messenger (bao gồm mục Nhóm), tự động cuộn tải danh sách để lấy `thread_id`, `thread_url` (hỗ trợ cả `/t/<id>` và `/e2ee/t/<id>`), tên nhóm và ảnh đại diện.
- Hỗ trợ ô **Thêm nhóm thủ công bằng URL/ID** cho những nhóm cũ ít tương tác nằm sâu dưới danh sách.
- Bảo toàn trạng thái `is_monitored` (đã tick chọn) của từng nhóm trong SQLite qua các lần làm mới hoặc khởi động lại máy.

#### 3) `GroupWatcherPool` (Bể quản lý các Tab theo dõi nhóm)
- Duy trì đúng 1 tab nền (đã tắt âm thanh - muted) cho mỗi nhóm có `is_monitored = true`; đóng tab ngay lập tức khi người dùng bỏ tick nhóm để giải phóng RAM.
- Định kỳ mỗi 60 giây chạy `Watchdog` kiểm tra tab có bị crash/mất kết nối không để tự động tải lại, đồng thời giữ vị trí cuộn luôn ở đáy khung chat.

#### 4) `MessageInterceptor & MediaHarvester` (Bắt tin nhắn mới & Tải trước đa phương tiện)
Ngay khi có dòng tin nhắn mới xuất hiện trong `[role="main"]`:
- **Khóa đồng bộ thao tác tab (`TabActionLock`):** Mọi thao tác thu thập tệp cần tương tác trên tab đều đi qua khóa tuần tự chung với bộ gửi tin nhắn để tuyệt đối không làm mất focus khung chat khi bot đang gõ gửi lại tin thu hồi.
- **Định danh dòng tin nhắn (`local_msg_id`):** Gắn thuộc tính đánh dấu `data-au-id="<uuid>"` lên phần tử dòng tin nhắn (`[role="row"]`), lưu kèm thông tin kế thừa tên/ID người gửi (xử lý trường hợp 1 người gửi nhiều tin nhắn liên tiếp không lặp lại tên/avatar ở các bong bóng giữa).
- **Trích xuất văn bản & Emoji:** Thu thập nội dung chữ giữ nguyên ngắt dòng (`\n`) và ghép thuộc tính `alt` của các thẻ `<img>` biểu diễn emoji nội dòng để không mất biểu tượng cảm xúc.
- **Thu thập đa phương tiện (`MediaHarvester` tương thích E2EE):**
  - Vì tài khoản đăng nhập là **nick phụ**, công cụ chấp nhận việc cuộc trò chuyện hiển thị trạng thái *Đã xem* để đổi lấy khả năng khôi phục đầy đủ media:
    1. **Ảnh, GIF, Sticker:** Đọc trực tiếp từ phần tử `<img>` đã được trình duyệt giải mã (hỗ trợ cả URL `fbcdn.net` và `blob:` thông qua `fetch` trong ngữ cảnh trang) để lưu vào `./data/media-cache/<thread_id>/<local_msg_id>/`.
    2. **Video & Tin nhắn thoại (Voice/Audio):** Tiêm hook ghi nhận `Blob` / `URL.createObjectURL` kết hợp kích hoạt tải/phát nháp ở chế độ tắt tiếng cho các video/voice mới (≤ 25 MB) để lưu thành tệp hoàn chỉnh đã giải mã trên ổ đĩa.
    3. **Tệp đính kèm (`.pdf`, `.zip`, `.docx`, ...):** Kiểm tra nhãn dung lượng trên bong bóng tệp; nếu ≤ 25 MB thì kích hoạt tải ngầm qua sự kiện `page.on('download')` của Playwright lưu thẳng vào thư mục cache. Nếu > 25 MB thì gắn cờ `has_oversized_media = 1` và không tải về.

#### 5) `UnsendDetector & IgnoreFilter` (Phát hiện thu hồi & Bộ lọc bỏ qua)
- **Phát hiện thu hồi thật (chống tin nhắn giả mạo & phân biệt chỉnh sửa):**
  - Lắng nghe qua `MutationObserver` khi một dòng tin nhắn đã lưu cache (`data-au-id`) bị mất bong bóng nội dung gốc và chuyển thành thông báo hệ thống thu hồi (*"... đã thu hồi một tin nhắn"* / *"... unsent a message"*).
  - Phân biệt rõ với sự kiện *"Đã chỉnh sửa"* (`Edited`): tin nhắn chỉnh sửa vẫn còn bong bóng nội dung nên chỉ cập nhật lại nội dung chữ trong cache, **không** báo thu hồi.
- **Quy trình lọc qua `IgnoreFilter`:**
  1. Kiểm tra `unsend_handled == 1` -> Bỏ qua nếu tin này đã được xử lý (chống gửi lặp).
  2. **Tự bỏ qua chính mình:** Nếu `is_self == 1` hoặc thông báo *"Bạn đã thu hồi một tin nhắn"* -> Bỏ qua ngay.
  3. **Đối chiếu Danh sách bỏ qua (`ignored_users`):** Kiểm tra quy tắc toàn cục (`scope_thread_id IS NULL`) và quy tắc riêng của nhóm hiện tại theo `sender_key` (UID / đường dẫn profile chuẩn hóa) hoặc `display_name` (tên hiển thị chuẩn hóa). Nếu trùng khớp -> Ghi nhật ký `IGNORED` và dừng.

#### 6) `ResendQueue & ComposerAutomator` (Hàng đợi & Gửi lại vào nhóm)
- Sử dụng hàng đợi FIFO riêng cho từng nhóm (giãn cách tối thiểu `1000ms` giữa 2 lần gửi) và chiếm quyền `TabActionLock` trước khi thao tác trên khung chat.
- **Định dạng nội dung gửi lại:**
  - Chỉ có chữ: `[Tên A] vừa thu hồi: <nội dung>`
  - Có cả chữ và media: `[Tên A] vừa thu hồi: <nội dung>` kèm theo toàn bộ tệp media gốc.
  - Chỉ có ảnh/video/voice/sticker/file: `[Tên A] vừa thu hồi:` kèm theo toàn bộ tệp media gốc.
  - Có tệp vượt quá 25 MB: `[Tên A] vừa thu hồi: <nội dung nếu có> (Có tệp đính kèm vượt quá giới hạn gửi lại 25MB của Messenger)`.
- **Thao tác gửi:** Nạp danh sách đường dẫn tệp vào `input[type="file"]` bằng `setInputFiles`, focus vào `[role="textbox"][contenteditable="true"]`, chèn văn bản giữ nguyên xuống dòng (`Shift+Enter`) và nhấn `Enter` để gửi; sau đó lưu kết quả vào bảng `unsend_logs`.

#### 7) `CacheCleaner` (Tự động giải phóng dung lượng)
- Chạy định kỳ mỗi 30 phút để xóa các bản ghi tin nhắn tạm và thư mục file media có tuổi đời vượt quá `cache_ttl_hours` (mặc định **24 giờ**) hoặc xóa cuốn chiếu từ tin cũ nhất khi thư mục `media-cache` vượt quá `max_cache_size_mb` (mặc định **2048 MB**).

---

## 6. Lược đồ Cơ sở Dữ liệu SQLite (`D:\messenger-anti-unsend\data\app.db`)

- **`settings`**: `key TEXT PRIMARY KEY, value TEXT` (cấu hình bật/tắt tổng, mẫu câu gửi lại, thời gian lưu cache, dung lượng cache tối đa, thông tin nick phụ, mật khẩu truy cập từ xa...).
- **`groups`**: `thread_id TEXT PRIMARY KEY, thread_url TEXT, name TEXT, avatar_url TEXT, is_monitored INTEGER DEFAULT 0, updated_at INTEGER`.
- **`ignored_users`**: `id INTEGER PRIMARY KEY AUTOINCREMENT, scope_thread_id TEXT NULL, match_type TEXT ('sender_key' | 'display_name'), match_value TEXT, note TEXT, created_at INTEGER`.
- **`cached_messages`**: `local_msg_id TEXT PRIMARY KEY, thread_id TEXT, sender_name TEXT, sender_key TEXT, is_self INTEGER, text_content TEXT, has_oversized_media INTEGER DEFAULT 0, unsend_handled INTEGER DEFAULT 0, created_at INTEGER`.
- **`cached_attachments`**: `id INTEGER PRIMARY KEY AUTOINCREMENT, local_msg_id TEXT, media_type TEXT ('image' | 'video' | 'audio' | 'sticker' | 'file'), file_path TEXT, file_size INTEGER, original_name TEXT`.
- **`unsend_logs`**: `id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT, group_name TEXT, sender_name TEXT, text_content TEXT, media_count INTEGER, action_taken TEXT ('RESENT' | 'IGNORED' | 'FAILED'), error_message TEXT, detected_at INTEGER`.

---

## 7. Bố cục Giao diện Người dùng (4 Màn hình)

1. **Tổng quan & Kết nối:** Hiển thị trạng thái nick phụ, nút *"Mở trình duyệt đăng nhập"*, nút bật/tạm dừng lắng nghe toàn cục, chỉ số nhóm đang mở / RAM / dung lượng Cache (kèm nút *"Dọn Cache ngay"*).
2. **Quản lý Nhóm chat:** Thanh tìm kiếm, nút quét lại danh sách nhóm, ô dán URL thêm nhóm thủ công, bảng danh sách nhóm có **Checkbox bật/tắt lắng nghe** và trạng thái kết nối trực tiếp của từng tab nhóm.
3. **Danh sách Bỏ qua (Ignore List):** Thêm/xóa người dùng được miễn trừ theo Tất cả nhóm hoặc Từng nhóm; tích hợp danh sách gợi ý **"Người vừa nhắn gần đây trong các nhóm theo dõi"** để bấm 1 chạm thêm ngay mà không cần tự tìm UID hay sợ gõ sai tên.
4. **Nhật ký Thu hồi & Cài đặt:** Lịch sử chi tiết các tin nhắn thu hồi đã phát hiện và xử lý; chỉnh sửa mẫu câu gửi lại, giới hạn lưu trữ Cache, tùy chọn khởi động cùng Windows và mật khẩu bảo vệ Web UI khi truy cập từ xa vào VPS.

---

## 8. Quyết định của Builder & Phần Để lại cho Kế hoạch Triển khai

### Các quyết định kỹ thuật do Builder đề xuất (Builder's Calls)
1. **Ngăn xếp thống nhất:** Dùng **Node.js + TypeScript + Playwright + SQLite + React UI + Windows System Tray** để chạy mượt trên cả Windows Desktop lẫn Windows VPS (kể cả khi tắt cửa sổ Remote Desktop).
2. **Thu thập Media chủ động (`MediaHarvester` + `TabActionLock`):** Tắt tiếng tab nền và chủ động giải mã/tải tệp đính kèm, voice, video ≤ 25 MB (thay vì chỉ nghe thụ động vốn sẽ bị mã hóa nhị phân trên các nhóm E2EE), chấp nhận hiển thị trạng thái *Đã xem* của nick phụ.
3. **Giới hạn an toàn 25 MB & Tự dọn Cache 24h / 2 GB:** Ngăn treo khung chat với tệp quá lớn và ngăn đầy ổ cứng khi treo VPS dài ngày.
4. **Chọn nhanh người gửi cho Ignore List:** Bổ sung danh sách chọn nhanh từ người nhắn gần đây bên cạnh nhập tay Tên/Link Facebook.

### Phần để lại cho giai đoạn Lập kế hoạch & Code (Left to the Builder)
- Tổ chức cây thư mục mã nguồn trong `D:\messenger-anti-unsend`, cấu hình script build/chạy và giao diện chi tiết các component React/Tailwind.
- Xây dựng bộ selector ngữ nghĩa đa tầng trên DOM thực tế của `messenger.com` kèm unit/integration tests mô phỏng sự kiện thêm mới, chỉnh sửa và thu hồi tin nhắn.
