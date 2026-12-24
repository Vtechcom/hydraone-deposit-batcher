# AGENTS.md

Hướng dẫn cho agent làm việc trong repo này.

- Đọc `docs/internal/spec-deposit-batcher.md` trước nếu có trên máy. Phần chưa có trong spec thì dừng và hỏi, không tự thiết kế.
- Trao đổi với Ania bằng tiếng Việt. Code, comment, commit và thông báo bằng tiếng Anh.
- Commit message không có dòng `Co-Authored-By`.
- Mở pull request ở dạng draft, chuyển sang ready khi chuẩn bị merge.
- Test bằng Vitest và `aiken check`. Không viết test cho trường hợp đơn giản. Mỗi điều kiện của hợp đồng phải có test cho trường hợp vi phạm.
- Repo public: không commit khoá, token, URL nội bộ, và không nhắc tên hay chép code của repo private.
- Chỉ dùng Cardano preprod. Không động vào container, thư mục trạng thái hay tiến trình không do việc này tạo ra.
