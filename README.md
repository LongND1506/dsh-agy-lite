# dsh-agy-lite

Provider **`antigravity`** cho DeepSeek Harness, chạy model của **Antigravity CLI (`agy`)** — bản nhẹ, không trang Settings, có pill hạn mức dưới composer.

Plugin thay thế `dsh-antigravity` cũ: cùng route `antigravity`, cùng id model cũ, nhưng catalogue lấy động từ `agy models`, effort level là level thật, prompt đi qua stdin (không giới hạn argv), và usage/cache được map đúng cho DSH.

## Cách hoạt động

Mỗi lượt gọi model:

```sh
agy --log-file <tmp> --print-timeout <N>s \
    --input-format stream-json --output-format stream-json \
    --model <base-model> --effort <level> --mode plan
```

- Prompt (system + toàn bộ hội thoại DSH + tool call/result) được ghi thành **một JSON line** vào stdin:
  `{"event":"user","message":{"role":"user","content":"..."}}`.
- stdout là NDJSON: `init` → `step_update` (`agent_response` text_delta/usage) → `result`.
- Adapter map text sang `text-delta`, usage sang `TokenUsage`, rồi `finish`.

Không spawn `--print` kèm argv nên transcript dài không bị giới hạn dòng lệnh; log của agy đi vào file tạm và bị xoá sau mỗi lượt.

## Model & effort

`agy models` trả về từng biến thể, ví dụ:

```
gemini-4-neon-high    Gemini Neon (High)
gemini-4-neon-medium  Gemini Neon (Medium)
...
```

Plugin gộp thành **một mục/model**, các suffix thành reasoning level:

| Model | Context | Levels |
|---|---|---|
| Gemini Neon | 1M | low, medium, high, xhigh |
| Gemini Carbon | 1M | low, medium, high |
| Gemini Helium | 1M | low, medium, high, xhigh |
| Gemini Hydrogen | 1M | low, medium, high, xhigh |
| Orchestrator (Neon) / (Carbon) | 1M | — |
| Claude Opus 5.5 | 256K | low, medium, high |
| Claude Sonnet 5.5 | 256K | low, medium, high |

Danh sách lấy trực tiếp từ `agy models` (cache 10 phút); nếu CLI lỗi, plugin dùng catalogue tĩnh cùng bộ model ở trên. Id cũ dạng `gemini-4-neon-high` vẫn resolve về `gemini-4-neon` + effort `high`.

## Hạn mức (pill dưới composer)

Route Host `GET /agy-lite/quota` đọc:

```sh
agy usage --json
```

và trả hai nhóm:

- **Gemini**: Weekly Limit Remaining + Five Hour Limit Remaining
- **Claude**: Weekly Limit Remaining + Five Hour Limit Remaining

Pill hiện phần còn lại theo tuần, ví dụ `Gemini 98% · Claude 100%`; rê chuột xem bucket 5 giờ, % còn lại và ngày reset. Bấm để đọc lại ngay; tự cập nhật mỗi 60 giây, Host cache 5 phút (lỗi 1 phút). Route yêu cầu phiên trình duyệt như mọi route Web GUI; không có phiên thì trả `401`.

## Cài đặt

Repo: <https://github.com/LongND1506/dsh-agy-lite>.

Yêu cầu: `agy` đã cài và **đã đăng nhập**:

```sh
agy login
agy models      # phải liệt kê model
```

Cài trực tiếp từ GitHub:

```sh
dsh plugin --profile desktop add github:LongND1506/dsh-agy-lite
dsh --profile desktop
```

Hoặc cài từ thư mục local:

```sh
dsh plugin --profile desktop add ./dsh-agy-lite
dsh --profile desktop
```

Hoặc **Plugins → Add plugin** và chọn thư mục này. Patch của bundle tắt row `llm-antigravity` của bản cũ (nếu còn), rồi bật `llm-agy-lite`.

Sau khi cài, chọn provider **Antigravity (agy)** trong model picker. Plugin không đổi model mặc định của bạn.

## Cấu hình

Sửa `config` của row `llm-agy-lite` trong `cordis.patch.yml` (hoặc để trống):

| Khóa | Mặc định | Ý nghĩa |
|---|---|---|
| `bin` | `~/.local/bin/agy` (hoặc `AGY_BIN`) | Đường dẫn tuyệt đối tới `agy` |
| `displayName` | `Antigravity (agy)` | Tên nhóm trong model picker |
| `mode` | `plan` | `plan` (chỉ đọc) \| `accept-edits` \| `auto` |
| `cwd` | `process.cwd()` | Thư mục chạy agy; DSH Desktop thường là workspace root |
| `maxOutputTokens` | `32768` | Metadata cho DSH; agy print không nhận `max_tokens` |
| `timeoutMs` | `600000` | Timeout một lượt (cũng là `--print-timeout`) |
| `quotaTimeoutMs` | `20000` | Timeout cho `agy models` / `agy usage` |
| `skipPermissions` | `false` | Thêm `--dangerously-skip-permissions` (chỉ dùng khi hiểu rõ) |
| `showQuota` | `true` | Đăng ký route + pill hạn mức |

Ví dụ:

```yaml
- id: llm-agy-lite
  name: dsh-agy-lite
  config:
    mode: plan
    showQuota: true
```

## Giới hạn — đọc trước khi dùng

- **Text-only bridge**: model nhận transcript nhưng **không gọi được tool DSH** (bash/read/edit/patch). Nó cũng không có quyền trả tool call về DSH. Phù hợp hỏi–đáp, viết, phân tích, review; không phù hợp để sửa file qua tool DSH.
- **Tool của agy**: agy có tool riêng; adapter bỏ qua các `step_update` tool. Ở `mode: plan` agy chỉ đọc. Nếu đổi `accept-edits`/`auto`, agy có thể tự sửa file trong `cwd` ngoài log/approval của DSH — chỉ bật khi bạn chấp nhận.
- **Chi phí nền**: mỗi lượt agy mang theo system prompt + tool schema (~21–22k token đầu vào). Cache của agy có thể giảm phần này (`cache_read_tokens`), nhưng không đảm bảo; DSH hiển thị đúng phần chưa cache + cached.
- **Ảnh/PDF**: không hỗ trợ; ảnh trong prompt được thay bằng ghi chú text. Adapter vẫn cài `imageRequestPricing`/`imageRequestTarget` để DSH compact hoặc đổi model khi lịch sử có ảnh — thiếu hai method này sẽ gây lỗi `MODEL_SWITCH_COMPACTION_FAILED`.
- **Tham số**: `temperature`, `stop`, `max_tokens` không được truyền (agy print không có cờ tương ứng).
- **Một lượt = một process agy**. Không giữ conversation riêng; mỗi lượt nhận toàn bộ transcript hiện tại của DSH.
- **Login**: agy dùng tài khoản Antigravity của bạn; plugin không đọc/ghi credential, chỉ gọi CLI.

## Đã kiểm chứng

Ngày 2026-12-25, DSH 0.3.0-rc.5, agy 1.6.4:

- `agy models` → parse đúng 8 model, gộp effort, context đúng; alias id cũ resolve.
- Một lượt thật `gemini-4-neon`/`medium` trả text, usage (`inputTokens`, `outputTokens`, `reasoningTokens`), và `BlockAssembler` của DSH lắp thành message text hợp lệ.
- `agy usage --json` → route `/agy-lite/quota` trả 2 nhóm Gemini/Claude, bucket weekly/5h.
- Chưa kiểm tra bằng mắt pill trên composer và chưa chọn provider này trong một Session thật; slot/route đã test qua service và fake Host.

## English

A lean Antigravity (`agy` CLI) provider for DeepSeek Harness. It registers `antigravity`, folds `agy models` effort variants into one entry per model with real reasoning levels, sends each serialized transcript over stdin using `agy --input-format stream-json`, streams the final text back, and exposes an allowance pill from `agy usage --json`. Text only: DSH tools are unavailable; the default `plan` mode is read-only. Requires `agy` installed and signed in (`agy login`).
