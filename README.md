# Đặt xe & Thiết bị nội bộ (Bản Online dùng chung)

Ứng dụng web quản lý đặt xe và thiết bị nội bộ **đồng bộ thời gian thực** giữa nhiều người dùng và thiết bị (máy tính & điện thoại).

## Điểm nâng cấp so với bản HTML lưu cục bộ
- **Lưu dữ liệu tập trung trên máy chủ** (`data/db.json` ghi atomic an toàn), mọi người mở link đều thấy chung một dữ liệu.
- **Đồng bộ thời gian thực (SSE)**: khi một người đặt xe, duyệt chuyến hay thêm xe, màn hình của những người khác tự động cập nhật ngay lập tức.
- **Chống đặt trùng lịch phía máy chủ**: tự động kiểm tra và cảnh báo trước khi gửi.
- **Hỗ trợ phân biệt đơn vị**: `km` cho ô tô/xe tải và `giờ` cho thiết bị nâng hạ.
- **Bộ lọc & tìm kiếm đầy đủ**: cho cả xe/thiết bị, lịch sử và nhật ký.
- **Khóa PIN quản trị (tùy chọn)**: nhân viên vẫn xem lịch & gửi yêu cầu đặt xe tự do; chỉ người có PIN mới thêm/sửa xe hoặc duyệt/hoàn tất chuyến.
- **Xuất CSV chuẩn Excel tiếng Việt (UTF-8 BOM)** và **Sao lưu / Khôi phục JSON**.
- **Không cần cài thư viện ngoài** (zero-dependency Node.js >= 18).

## Chạy thử trên máy cá nhân / mạng LAN
```bash
cd fleet-booking
node server.js
```
Mở trình duyệt tại `http://localhost:3000` (hoặc `http://<IP-máy-bạn>:3000` để đồng nghiệp cùng mạng Wi-Fi truy cập).

## Đưa web lên online miễn phí (để gửi link qua Zalo cho cả công ty)

### Cách 1: Render.com (dễ nhất, dùng sẵn `render.yaml`)
1. Đưa thư mục `fleet-booking` lên một repo **GitHub**.
2. Đăng nhập [render.com](https://render.com) → **New** → **Web Service** → chọn repo GitHub vừa tạo.
3. Cấu hình tự động nhận diện từ `render.yaml` (`Start Command: node server.js`, Health check `/api/health`).
4. Nhấn **Deploy** → nhận link `https://ten-app.onrender.com` để gửi cho mọi người dùng!

> Lưu ý: Gói miễn phí của Render có thể reset ổ đĩa khi redeploy. Hãy định kỳ tải file sao lưu JSON trong mục **Cài đặt**, hoặc gắn Persistent Disk và đặt biến môi trường `DATA_FILE=/var/data/db.json`.

### Cách 2: Railway / Fly.io / VPS (Docker)
Dự án đã có sẵn `Dockerfile`. Chỉ cần triển khai trực tiếp từ repo GitHub hoặc chạy:
```bash
docker build -t dat-xe-noi-bo .
docker run -d -p 3000:3000 -v $(pwd)/data:/app/data dat-xe-noi-bo
```

## Biến môi trường hỗ trợ
| Biến | Mặc định | Mô tả |
|------|----------|-------|
| `PORT` | `3000` | Cổng chạy server |
| `DATA_FILE` | `./data/db.json` | Đường dẫn lưu file dữ liệu |
| `TZ_NAME` | `Asia/Ho_Chi_Minh` | Múi giờ mặc định |
