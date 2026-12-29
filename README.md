# Đặt xe & Thiết bị nội bộ (Bản Online dùng chung)

Ứng dụng web quản lý đặt xe và thiết bị nội bộ **đồng bộ thời gian thực** giữa nhiều người dùng và thiết bị (máy tính & điện thoại).

## Lưu dữ liệu vĩnh viễn trên Render Free (quan trọng!)
Gói **Free** của Render xóa ổ đĩa tạm (`data/db.json`) mỗi khi máy chủ ngủ (~15 phút không có người mở) hoặc khi redeploy.  
Để **không bao giờ mất dữ liệu**, ứng dụng đã tích hợp sẵn kết nối **cloud miễn phí (không cần cài thư viện ngoài)** qua **biến môi trường (Environment Variables)** trên Render:

### Cách A: Firebase Realtime Database (khuyên dùng — chỉ cần 1 biến!)
1. Vào [console.firebase.google.com](https://console.firebase.google.com) → tạo project miễn phí.
2. Vào **Build → Realtime Database → Create Database** → chọn khu vực **Singapore (`asia-southeast1`)** → chọn chế độ **Test mode** (sau đó có thể giới hạn quyền và dùng `FIREBASE_AUTH` nếu muốn).
3. Copy đường dẫn database (dạng `https://ten-project-default-rtdb.asia-southeast1.firebasedatabase.app`).
4. Vào **Render → Service `dat-xe-noi-bo` → Environment → Add Environment Variable**:
   - Key: `FIREBASE_DB_URL`
   - Value: đường dẫn database vừa copy
   *(Tùy chọn: nếu bật quy tắc bảo mật, thêm `FIREBASE_AUTH` là database secret/token.)*
5. Render tự động khởi động lại → mở **Cài đặt** trong web sẽ thấy badge xanh **Cloud (Firebase Realtime Database — lưu vĩnh viễn)**!

### Cách B: Upstash Redis (miễn phí, tốc độ rất nhanh)
1. Đăng ký miễn phí tại [upstash.com](https://upstash.com) → tạo 1 Redis Database (chọn khu vực Singapore).
2. Vào tab **REST API**, copy 2 giá trị:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`
3. Thêm cả 2 biến này vào **Render → Environment** → lưu lại.

## Biến môi trường hỗ trợ
| Biến | Mặc định | Mô tả |
|------|----------|-------|
| `PORT` | `3000` | Cổng chạy server |
| `FIREBASE_DB_URL` | *(trống)* | URL Firebase Realtime Database để lưu vĩnh viễn |
| `FIREBASE_AUTH` | *(trống)* | Token/secret tùy chọn cho Firebase |
| `UPSTASH_REDIS_REST_URL` | *(trống)* | URL REST của Upstash Redis |
| `UPSTASH_REDIS_REST_TOKEN` | *(trống)* | Token REST của Upstash Redis |
| `DB_KEY` | `fleet_booking_db_v1` | Tên nhánh/key lưu trên cloud |
| `SEED_SAMPLE` | `false` | Đặt `true` nếu muốn tạo kèm 2 booking & 1 nhật ký mẫu khi khởi tạo lần đầu |
| `DATA_FILE` | `./data/db.json` | Đường dẫn lưu file khi chạy cục bộ / VPS có volume |
| `TZ_NAME` | `Asia/Ho_Chi_Minh` | Múi giờ mặc định |

## Chạy trên máy cá nhân / mạng LAN
```bash
node server.js
```
Mở `http://localhost:3000` (hoặc `http://<IP-máy-bạn>:3000` cho đồng nghiệp cùng Wi-Fi).

## Triển khai Docker / Railway / Fly.io / VPS
```bash
docker build -t dat-xe-noi-bo .
docker run -d -p 3000:3000 -v $(pwd)/data:/app/data dat-xe-noi-bo
```
