use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// sidecar 后端（sim / multi-DS / radio）的进程管理。
///
/// 形态（ADR-0007 v2 决策 6）：Node 运行时 + esbuild 单体脚本经 externalBin 收进 .app，
/// bundle 签名整体覆盖（子进程不单独触发 Gatekeeper）。
/// 运行时布局：与主程序同目录（prod=Contents/MacOS，dev=target/{debug,release}），
/// Tauri 打包时去掉 target triple 后缀（产物名见 SIDEKICKS 表）。
///
/// 停止语义（审查修正）：TERM → 有界等待（≤1.5s，让 multi-DS 走优雅关停：
/// 全部 disable 后退出）→ 超时 SIGKILL 兜底 → wait() 收尸（不留僵尸）。
struct ManagedProcess {
    child: Child,
    started: Instant,
}

/// sidecar 名 → 打包后的（去 triple 后缀的）脚本文件名（严格白名单，防路径穿越）
const SIDEKICKS: &[(&str, &str)] = &[
    ("sim", "roboatc-sim.cjs"),
    ("multids", "roboatc-multids.cjs"),
    ("radio", "roboatc-radio.cjs"),
];

/// 单份侧车日志活跃文件上限（2 MiB）；轮转保留 1 份 `.log.1`（≤2 MiB），单侧车总上限 ≤4 MiB
const SIDECAR_LOG_ROTATE_MAX_BYTES: u64 = 2 * 1024 * 1024;
/// `read_sidecar_logs` 默认返回总字节上限（64 KiB）
const SIDECAR_LOG_READ_DEFAULT_BYTES: usize = 64 * 1024;
/// `read_sidecar_logs` 硬上限（512 KiB），防止误传超大参数触发 OOM
const SIDECAR_LOG_READ_HARD_MAX_BYTES: usize = 512 * 1024;
/// 更新检查缓存有效期（15 分钟）；同通道/同端点安装直接复用，消除重复 `check()`
const UPDATER_CACHE_TTL: Duration = Duration::from_secs(15 * 60);

type ProcMap = Mutex<HashMap<String, ManagedProcess>>;

/// 锁获取（中毒恢复：锁内代码无 panic 路径，中毒只意味着前任持有者异常退出——
/// 恢复数据继续，不 panic 带崩主线程）
fn lock_or_recover<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn binaries_dir() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(exe.parent().ok_or("无父目录")?.to_path_buf())
}

fn sidecar_log_dir() -> PathBuf {
    std::env::temp_dir().join("roboatc")
}

fn validate_sidecar_key(which: &str) -> Result<(&'static str, &'static str), String> {
    SIDEKICKS
        .iter()
        .copied()
        .find(|(k, _)| *k == which)
        .ok_or_else(|| format!("未知后端 {which}"))
}

fn sidecar_log_paths(log_dir: &Path, which: &str) -> Result<(PathBuf, PathBuf), String> {
    let (key, _) = validate_sidecar_key(which)?;
    Ok((
        log_dir.join(format!("{key}.log")),
        log_dir.join(format!("{key}.log.1")),
    ))
}

/// 校验日志目录本身不是符号链接（防共享 `/tmp` 预建符号链接逃逸；macOS `/var` 祖先软链不受影响）。
/// 返回 `Ok(true)` 表示目录存在，`Ok(false)` 表示尚不存在（仅当 `allow_missing == true`）。
fn ensure_safe_log_dir(log_dir: &Path, allow_missing: bool) -> Result<bool, String> {
    let meta = match fs::symlink_metadata(log_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if allow_missing {
                return Ok(false);
            }
            return Err(format!("日志目录不存在: {e}"));
        }
        Err(e) => return Err(format!("读取日志目录元数据失败: {e}")),
    };
    if meta.file_type().is_symlink() {
        return Err("拒绝使用符号链接作为日志目录".into());
    }
    if !meta.file_type().is_dir() {
        return Err("日志目录路径不是目录".into());
    }
    Ok(true)
}

/// 校验目标日志文件严格位于本应用日志目录内且不是符号链接（防路径穿越与符号链接逃逸）。
/// 返回 `Ok(true)` 表示常规文件存在，`Ok(false)` 表示不存在（仅当 `allow_missing == true`）。
fn ensure_safe_log_file_path(
    log_dir: &Path,
    path: &Path,
    allow_missing: bool,
) -> Result<bool, String> {
    let dir_exists = ensure_safe_log_dir(log_dir, allow_missing)?;
    if !dir_exists {
        return Ok(false);
    }
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if allow_missing {
                return Ok(false);
            }
            return Err(format!("日志文件不存在: {e}"));
        }
        Err(e) => return Err(format!("读取日志元数据失败: {e}")),
    };
    if meta.file_type().is_symlink() {
        return Err("拒绝访问符号链接日志文件".into());
    }
    if !meta.file_type().is_file() {
        return Err("日志路径不是常规文件".into());
    }
    let canon_dir = fs::canonicalize(log_dir).map_err(|e| format!("解析日志目录失败: {e}"))?;
    let canon_file = fs::canonicalize(path).map_err(|e| format!("解析日志路径失败: {e}"))?;
    if !canon_file.starts_with(&canon_dir) || canon_file.parent() != Some(canon_dir.as_path()) {
        return Err("日志路径超出应用日志目录边界".into());
    }
    Ok(true)
}

/// 读文件尾部最多 `max_bytes` 字节（O(max_bytes) 内存与 I/O，不整文件读入）
fn read_file_tail_bytes(path: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    if max_bytes == 0 {
        return Ok(Vec::new());
    }
    let mut file = File::open(path).map_err(|e| format!("打开日志文件失败: {e}"))?;
    let len = file
        .metadata()
        .map_err(|e| format!("读取日志长度失败: {e}"))?
        .len();
    let to_read = (len as usize).min(max_bytes);
    if to_read == 0 {
        return Ok(Vec::new());
    }
    let start = len.saturating_sub(to_read as u64);
    file.seek(SeekFrom::Start(start))
        .map_err(|e| format!("定位日志尾部失败: {e}"))?;
    let mut buf = vec![0u8; to_read];
    file.read_exact(&mut buf)
        .map_err(|e| format!("读取日志内容失败: {e}"))?;
    Ok(buf)
}

/// 有界轮转侧车日志写入器：活跃文件达 `max_bytes` 时轮转至 `.log.1` 并重开新文件，
/// 杜绝长时间运行下日志无限膨胀。
struct RotatingLogWriter {
    log_dir: PathBuf,
    active_path: PathBuf,
    backup_path: PathBuf,
    max_bytes: u64,
    written: u64,
    file: Option<File>,
}

impl RotatingLogWriter {
    fn open(log_dir: &Path, which: &str, max_bytes: u64) -> Result<Self, String> {
        if max_bytes == 0 {
            return Err("日志上限必须大于 0".into());
        }
        let (active_path, backup_path) = sidecar_log_paths(log_dir, which)?;
        let _ = ensure_safe_log_dir(log_dir, true)?;
        fs::create_dir_all(log_dir).map_err(|e| format!("创建日志目录失败: {e}"))?;
        let active_exists = ensure_safe_log_file_path(log_dir, &active_path, true)?;
        let _ = ensure_safe_log_file_path(log_dir, &backup_path, true)?;

        // 重启时保留上一次非空日志到 .log.1（同时裁剪超限旧日志，确保历史版本遗留大文件也被收口）
        if active_exists {
            let old_len = fs::metadata(&active_path).map(|m| m.len()).unwrap_or(0);
            if old_len > max_bytes {
                let tail = read_file_tail_bytes(&active_path, max_bytes as usize)?;
                let mut bak = OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(&backup_path)
                    .map_err(|e| format!("写入轮转备份日志失败: {e}"))?;
                bak.write_all(&tail)
                    .map_err(|e| format!("写入轮转备份日志失败: {e}"))?;
                let _ = fs::remove_file(&active_path);
            } else if old_len > 0 {
                let _ = fs::rename(&active_path, &backup_path);
            }
        }

        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&active_path)
            .map_err(|e| format!("日志文件创建失败: {e}"))?;

        Ok(Self {
            log_dir: log_dir.to_path_buf(),
            active_path,
            backup_path,
            max_bytes,
            written: 0,
            file: Some(file),
        })
    }

    fn rotate(&mut self) -> std::io::Result<()> {
        if let Some(mut f) = self.file.take() {
            let _ = f.flush();
        }
        // 二次防线：轮转前确认活跃路径与备份路径均未被替换为符号链接
        if ensure_safe_log_file_path(&self.log_dir, &self.active_path, true).is_err()
            || ensure_safe_log_file_path(&self.log_dir, &self.backup_path, true).is_err()
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "log path rejected",
            ));
        }
        if self.active_path.exists() {
            let _ = fs::rename(&self.active_path, &self.backup_path);
        }
        let fresh = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&self.active_path)?;
        self.file = Some(fresh);
        self.written = 0;
        Ok(())
    }

    fn write_chunk(&mut self, data: &[u8]) -> std::io::Result<()> {
        if data.is_empty() {
            return Ok(());
        }
        let cap = self.max_bytes as usize;
        if data.len() >= cap {
            // 单块即超过上限：轮转旧文件后仅保留本块末尾 cap 字节，严格守住文件体积上限
            if self.written > 0 {
                self.rotate()?;
            } else if let Some(mut f) = self.file.take() {
                let _ = f.flush();
                let fresh = OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(&self.active_path)?;
                self.file = Some(fresh);
                self.written = 0;
            }
            let tail = &data[data.len() - cap..];
            if let Some(f) = self.file.as_mut() {
                f.write_all(tail)?;
                f.flush()?;
            }
            self.written = tail.len() as u64;
            return Ok(());
        }

        if self.written.saturating_add(data.len() as u64) > self.max_bytes {
            self.rotate()?;
        }
        if let Some(f) = self.file.as_mut() {
            f.write_all(data)?;
            f.flush()?;
        }
        self.written = self.written.saturating_add(data.len() as u64);
        Ok(())
    }
}

fn spawn_log_pipe_pump<R: Read + Send + 'static>(
    mut reader: R,
    writer: Arc<Mutex<RotatingLogWriter>>,
) {
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let mut guard = lock_or_recover(&writer);
                    let _ = guard.write_chunk(&buf[..n]);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    });
}

fn spawn_backend(app: &AppHandle, which: &str) -> Result<(), String> {
    let procs = app.state::<ProcMap>();
    let (key, bundle_name) = validate_sidecar_key(which)?;

    let dir = binaries_dir()?;
    let node = dir.join("node");
    // sidecar 脚本解析:dev=与可执行同目录(平铺的 target/{debug,release});
    // 发版包在 Contents/Resources/——2026-09-27 挪出 MacOS/(MacOS/ 里的非 Mach-O
    // 会被 codesign --deep 写 xattr 签名,updater 纯文件解包丢 xattr 后严格校验必挂;
    // Resources/ 里只是哈希密封资源,sidecar 由 bundled node 解释执行不靠所在目录)
    let script = [dir.join(bundle_name), dir.join("../Resources").join(bundle_name)]
        .into_iter()
        .find(|p| p.exists())
        .ok_or_else(|| {
            format!(
                "未找到 sidecar 脚本 {}（先跑 scripts/prepare-sidecars.mjs）",
                bundle_name
            )
        })?;
    if !node.exists() {
        return Err(format!(
            "未找到 sidecar 运行时 {}（先跑 scripts/prepare-sidecars.mjs）",
            node.display()
        ));
    }

    let mut map = lock_or_recover(&procs);
    // 幂等：已在运行 → Ok（先于日志打开检查，避免重复调用清空运行中日志）
    if let Some(p) = map.get_mut(key) {
        if matches!(p.child.try_wait(), Ok(None)) {
            return Ok(());
        }
    }

    // 有界轮转日志写入器（GUI 进程无终端；单文件 ≤2 MiB + 1 份备份）
    let log_dir = sidecar_log_dir();
    let log_writer = Arc::new(Mutex::new(RotatingLogWriter::open(
        &log_dir,
        key,
        SIDECAR_LOG_ROTATE_MAX_BYTES,
    )?));

    // 单次持锁完成 检查→spawn→insert（防并发同名双 spawn 竞态）
    let mut child = Command::new(&node)
        .arg(&script)
        .current_dir(&dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动 {key} 失败: {e}"))?;

    if let Some(stdout) = child.stdout.take() {
        spawn_log_pipe_pump(stdout, Arc::clone(&log_writer));
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_log_pipe_pump(stderr, log_writer);
    }

    map.insert(
        key.to_string(),
        ManagedProcess {
            child,
            started: Instant::now(),
        },
    );
    Ok(())
}

/// 优雅停止：TERM → ≤1.5s 等退出 → KILL 兜底 → wait() 收尸。幂等：不在运行 → Ok。
fn stop_backend(app: &AppHandle, which: &str) -> Result<(), String> {
    let procs = app.state::<ProcMap>();
    let mut map = lock_or_recover(&procs);
    let Some(mut p) = map.remove(which) else {
        return Ok(()); // 幂等：未在运行不报错
    };
    if matches!(p.child.try_wait(), Ok(Some(_))) {
        return Ok(()); // 已自行退出
    }
    terminate_gracefully(&mut p.child);
    Ok(())
}

fn terminate_gracefully(child: &mut Child) {
    // SIGTERM（multi-DS 注册了 TERM handler → 先 disable 全部再退出）
    let pid = child.id() as i32;
    unsafe {
        kill(pid, SIGTERM);
    }
    // 有界等待退出（multi-DS 关停只需发几个 UDP 包，亚秒级）
    let deadline = Instant::now() + Duration::from_millis(1500);
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => return, // 已退出（try_wait 完成收割，无僵尸）
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(_) => return,
        }
    }
    // 超时兜底：SIGKILL + wait 收尸
    let _ = child.kill();
    let _ = child.wait();
}

// 极简 libc 绑定（避免为 kill/signal 两个调用引入 libc crate 依赖）
const SIGTERM: i32 = 15;
const SIGINT: i32 = 2;
extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
    fn signal(sig: i32, handler: usize) -> i32;
}

/// SIGTERM/SIGINT 优雅退场标志（2026-09-27 E2E 发现:kill 杀壳不走菜单退出路径,
/// RunEvent::Exit 不触发——sidecar 变 PPID=1 孤儿,霸占 5899/15801,下一轮 sidecar
/// EADDRINUSE 而死、新壳反而挂接旧代码后端,即 9-6"僵尸 sim"排障的根因）。
/// handler 内只置原子标志,排空由常驻线程执行(signal handler 不可碰锁/堆分配）。
static SIGNAL_EXIT_SEEN: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
extern "C" fn on_exit_signal(_sig: i32) {
    SIGNAL_EXIT_SEEN.store(true, std::sync::atomic::Ordering::SeqCst);
}

/// 信号→优雅排空 sidecar→exit(0)。幂等:与 RunEvent::Exit 钩子共用 drain 语义,
/// 谁先到谁清;两者都错过时 SIGKILL 兜底在 terminate_gracefully 内。
fn spawn_signal_exit_watcher(app: AppHandle) {
    unsafe {
        signal(SIGTERM, on_exit_signal as *const () as usize);
        signal(SIGINT, on_exit_signal as *const () as usize);
    }
    thread::spawn(move || loop {
        if SIGNAL_EXIT_SEEN.load(std::sync::atomic::Ordering::SeqCst) {
            let procs = app.state::<ProcMap>();
            let mut map = lock_or_recover(&procs);
            for (_, mut p) in map.drain() {
                terminate_gracefully(&mut p.child);
            }
            std::process::exit(0);
        }
        thread::sleep(Duration::from_millis(200));
    });
}

// ---- 有界侧车日志读取与脱敏（供诊断包挂载）----

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SidecarLogEntry {
    which: String,
    content: String,
    total_bytes: u64,
    returned_bytes: usize,
    truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SidecarLogsPayload {
    max_bytes: usize,
    total_returned_bytes: usize,
    logs: Vec<SidecarLogEntry>,
}

/// 水位公平分配预算：确保所有侧车日志返回总字节数不超过 `budget`，同时不浪费空闲侧车配额
fn allocate_log_budgets(sizes: &[u64], budget: usize) -> Vec<usize> {
    let n = sizes.len();
    let mut alloc = vec![0usize; n];
    if budget == 0 || n == 0 {
        return alloc;
    }
    let mut order: Vec<usize> = (0..n).filter(|&i| sizes[i] > 0).collect();
    order.sort_by_key(|&i| sizes[i]);
    let mut remaining = budget;
    for (pos, &idx) in order.iter().enumerate() {
        let left = order.len() - pos;
        let share = remaining / left;
        let give = (sizes[idx] as usize).min(share);
        alloc[idx] = give;
        remaining = remaining.saturating_sub(give);
    }
    // 处理整数除法余数（最多 left-1 字节），分配给仍有缺口的日志
    if remaining > 0 {
        for &idx in &order {
            if remaining == 0 {
                break;
            }
            let cap = sizes[idx] as usize;
            if alloc[idx] < cap {
                let extra = (cap - alloc[idx]).min(remaining);
                alloc[idx] += extra;
                remaining -= extra;
            }
        }
    }
    alloc
}

/// 从可能截断在多字节 UTF-8 中间的字节切片尾部安全解码为字符串
fn decode_tail_utf8_lossy(bytes: &[u8]) -> String {
    let mut start = 0;
    // 跳过头部 UTF-8 续字节（10xxxxxx），避免截断处出现多余 U+FFFD
    while start < bytes.len() && (bytes[start] & 0b1100_0000) == 0b1000_0000 {
        start += 1;
    }
    String::from_utf8_lossy(&bytes[start..]).into_owned()
}

/// 按 UTF-8 字符边界截取字符串尾部，确保结果字节数 `<= max_bytes`
fn truncate_tail_utf8(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    if max_bytes == 0 {
        return (String::new(), !text.is_empty());
    }
    let mut start = text.len() - max_bytes;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    (text[start..].to_string(), true)
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'+' | b'/' | b'=')
}

fn is_path_segment_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')
}

fn is_email_local_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'%' | b'+' | b'-')
}

fn is_email_domain_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')
}

fn starts_with_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    haystack.len() >= needle.len()
        && haystack.as_bytes()[..needle.len()].eq_ignore_ascii_case(needle.as_bytes())
}

fn redact_pem_blocks(input: &str) -> String {
    let begin_prefix = concat!("---", "--BEGIN ");
    let priv_marker = concat!("PRIVATE ", "KEY", "---", "--");
    let end_prefix = concat!("---", "--END ");
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find(begin_prefix) {
        out.push_str(&rest[..pos]);
        let tail = &rest[pos..];
        let header_end = tail.find('\n').unwrap_or(tail.len());
        let header = &tail[..header_end];
        if header.contains(priv_marker) {
            out.push_str("[REDACTED_PRIVATE_KEY]");
            if let Some(end_pos) = tail.find(end_prefix) {
                let after_end = &tail[end_pos..];
                let end_line_len = after_end.find('\n').unwrap_or(after_end.len());
                rest = &after_end[end_line_len..];
            } else {
                // 截断发生在私钥块内部：丢弃剩余全部私钥体
                return out;
            }
        } else {
            out.push_str(begin_prefix);
            rest = &tail[begin_prefix.len()..];
        }
    }
    out.push_str(rest);
    out
}

fn redact_home_paths(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let unix_users = concat!("/", "Users", "/");
    let unix_home = concat!("/", "home", "/");
    let win_users_bs = concat!(":\\", "Users", "\\");
    let win_users_fs = concat!(":/", "Users", "/");

    while i < bytes.len() {
        let rest = &input[i..];
        // Unix /Users/<name>/
        if rest.starts_with(unix_users) {
            let seg_start = i + unix_users.len();
            let mut seg_end = seg_start;
            while seg_end < bytes.len() && is_path_segment_char(bytes[seg_end]) {
                seg_end += 1;
            }
            if seg_end > seg_start && seg_end < bytes.len() && bytes[seg_end] == b'/' {
                out.push_str(unix_users);
                out.push_str("[REDACTED]/");
                i = seg_end + 1;
                continue;
            }
        }
        // Unix /home/<name>/ （精确豁免 FRC roboRIO 标准系统路径 /home/lvuser/）
        if rest.starts_with(unix_home) {
            let seg_start = i + unix_home.len();
            let mut seg_end = seg_start;
            while seg_end < bytes.len() && is_path_segment_char(bytes[seg_end]) {
                seg_end += 1;
            }
            if seg_end > seg_start && seg_end < bytes.len() && bytes[seg_end] == b'/' {
                let seg = &input[seg_start..seg_end];
                out.push_str(unix_home);
                if seg == "lvuser" {
                    out.push_str("lvuser/");
                } else {
                    out.push_str("[REDACTED]/");
                }
                i = seg_end + 1;
                continue;
            }
        }
        // Windows <Drive>:\Users\<name>\ 或 <Drive>:/Users/<name>/
        if bytes[i].is_ascii_alphabetic()
            && i + 1 < bytes.len()
            && (starts_with_ignore_ascii_case(&input[i + 1..], win_users_bs)
                || starts_with_ignore_ascii_case(&input[i + 1..], win_users_fs))
        {
            let sep = bytes[i + 2];
            let prefix_len = 1 + win_users_bs.len();
            let seg_start = i + prefix_len;
            let mut seg_end = seg_start;
            while seg_end < bytes.len() && is_path_segment_char(bytes[seg_end]) {
                seg_end += 1;
            }
            if seg_end > seg_start && seg_end < bytes.len() && bytes[seg_end] == sep {
                out.push_str(&input[i..seg_start]);
                out.push_str("[REDACTED]");
                out.push(sep as char);
                i = seg_end + 1;
                continue;
            }
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

/// 判断键值对字段名是否为敏感凭据键：
/// - 精确匹配 `token`/`api_key`/`apikey`/`api-key`/`password`/`passwd`/`passphrase`/`secret`
/// - 下划线/连字符复合后缀（如 `ROBOATC_LAN_TOKEN`、`MULTI_DS_LAN_TOKEN`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`）
/// - 驼峰复合后缀（如 `pairingToken`、`wpaPassphrase`、`clientSecret`、`wifiPassword`）
/// - 避免误伤非敏感计数/配置后缀（如 `tokenCount`、`maxTokens`、`token_len`）
fn is_sensitive_kv_key(ident: &str) -> bool {
    let lower = ident.to_ascii_lowercase();
    const SUFFIXES: &[&str] = &[
        "api_key",
        "apikey",
        "api-key",
        "passphrase",
        "password",
        "passwd",
        "secret",
        "token",
    ];
    for &suf in SUFFIXES {
        if lower == suf {
            return true;
        }
        if lower.ends_with(suf) && lower.len() > suf.len() {
            let prefix_len = lower.len() - suf.len();
            let prev = ident.as_bytes()[prefix_len - 1];
            let suf_first = ident.as_bytes()[prefix_len];
            if prev == b'_' || prev == b'-' || suf_first.is_ascii_uppercase() {
                return true;
            }
        }
    }
    false
}

fn redact_tokens_and_secrets(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        let rest = &input[i..];

        // 1. 存储键名（与 diagnostics.ts diagSanityCheck 口径一致）
        if starts_with_ignore_ascii_case(rest, "roboatc.ai.key") {
            out.push_str("[REDACTED_KEY_REF]");
            i += "roboatc.ai.key".len();
            continue;
        }
        if starts_with_ignore_ascii_case(rest, "ghpaths.ai.key") {
            out.push_str("[REDACTED_KEY_REF]");
            i += "ghpaths.ai.key".len();
            continue;
        }

        // 2. sk-* API 密钥（如 sk-proj-..., sk-ant-..., sk-xxxx）
        if rest.starts_with("sk-") {
            let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            if prev_ok {
                let mut end = i + 3;
                while end < bytes.len()
                    && (bytes[end].is_ascii_alphanumeric()
                        || bytes[end] == b'-'
                        || bytes[end] == b'_')
                {
                    end += 1;
                }
                if end - (i + 3) >= 8 {
                    out.push_str("[REDACTED_KEY]");
                    i = end;
                    continue;
                }
            }
        }

        // 3. GitHub token 前缀（ghp_/gho_/ghu_/ghs_/ghr_/github_pat_）
        let gh_prefix = ["github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_"]
            .iter()
            .copied()
            .find(|p| rest.starts_with(p));
        if let Some(prefix) = gh_prefix {
            let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            if prev_ok {
                let mut end = i + prefix.len();
                while end < bytes.len()
                    && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_')
                {
                    end += 1;
                }
                if end - (i + prefix.len()) >= 10 {
                    out.push_str("[REDACTED_TOKEN]");
                    i = end;
                    continue;
                }
            }
        }

        // 4. Bearer <token>
        if starts_with_ignore_ascii_case(rest, "bearer ") {
            let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            if prev_ok {
                let mut val_start = i + "bearer ".len();
                while val_start < bytes.len() && bytes[val_start] == b' ' {
                    val_start += 1;
                }
                let mut val_end = val_start;
                while val_end < bytes.len() && is_token_char(bytes[val_end]) {
                    val_end += 1;
                }
                if val_end - val_start >= 8 {
                    out.push_str(&input[i..val_start]);
                    out.push_str("[REDACTED]");
                    i = val_end;
                    continue;
                }
            }
        }

        // 5. 常见与复合敏感键值（含 *_TOKEN、*_API_KEY、pairingToken、wpaPassphrase、passphrase 等）
        if is_ident_start(bytes[i]) && (i == 0 || !is_ident_char(bytes[i - 1])) {
            let mut ident_end = i + 1;
            while ident_end < bytes.len() && is_ident_char(bytes[ident_end]) {
                ident_end += 1;
            }
            let ident = &input[i..ident_end];
            if is_sensitive_kv_key(ident) {
                let mut after_key = ident_end;
                if after_key < bytes.len()
                    && (bytes[after_key] == b'"' || bytes[after_key] == b'\'')
                {
                    after_key += 1;
                }
                while after_key < bytes.len() && bytes[after_key] == b' ' {
                    after_key += 1;
                }
                if after_key < bytes.len()
                    && (bytes[after_key] == b'=' || bytes[after_key] == b':')
                {
                    let mut sep_pos = after_key + 1;
                    while sep_pos < bytes.len() && bytes[sep_pos] == b' ' {
                        sep_pos += 1;
                    }
                    let quote = if sep_pos < bytes.len()
                        && (bytes[sep_pos] == b'"' || bytes[sep_pos] == b'\'')
                    {
                        let q = bytes[sep_pos];
                        sep_pos += 1;
                        Some(q)
                    } else {
                        None
                    };
                    let val_start = sep_pos;
                    let mut val_end = val_start;
                    while val_end < bytes.len() {
                        let b = bytes[val_end];
                        if let Some(q) = quote {
                            if b == q || b == b'\n' || b == b'\r' {
                                break;
                            }
                        } else if b.is_ascii_whitespace()
                            || matches!(
                                b,
                                b',' | b';' | b'&' | b')' | b']' | b'}' | b'"' | b'\''
                            )
                        {
                            break;
                        }
                        val_end += 1;
                    }
                    if val_end > val_start {
                        out.push_str(&input[i..val_start]);
                        out.push_str("[REDACTED]");
                        i = val_end;
                        continue;
                    }
                }
            }
        }

        let ch = rest.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_emails(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if is_email_local_char(bytes[i]) {
            let mut at_pos = i;
            while at_pos < bytes.len() && is_email_local_char(bytes[at_pos]) {
                at_pos += 1;
            }
            if at_pos > i && at_pos + 3 < bytes.len() && bytes[at_pos] == b'@' {
                let dom_start = at_pos + 1;
                let mut dom_end = dom_start;
                while dom_end < bytes.len() && is_email_domain_char(bytes[dom_end]) {
                    dom_end += 1;
                }
                let domain = &input[dom_start..dom_end];
                if let Some(dot) = domain.rfind('.') {
                    let tld = &domain[dot + 1..];
                    if dot > 0
                        && tld.len() >= 2
                        && tld.bytes().all(|b| b.is_ascii_alphabetic())
                        && !domain.starts_with('.')
                        && !domain.contains("..")
                    {
                        out.push_str("[REDACTED_EMAIL]");
                        i = dom_end;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 侧车日志脱敏：移除私钥、API Key、Token、凭据键值、个人主目录路径与邮箱，
/// 同时保留 `/home/lvuser/`、局域网/机器人 IP（如 `10.88.10.2`/`127.0.0.1`）与时间戳。
fn sanitize_log_text(raw: &str) -> String {
    let s1 = redact_pem_blocks(raw);
    let s2 = redact_home_paths(&s1);
    let s3 = redact_tokens_and_secrets(&s2);
    redact_emails(&s3)
}

fn read_sidecar_logs_from_dir(
    log_dir: &Path,
    max_bytes: Option<usize>,
) -> Result<SidecarLogsPayload, String> {
    let effective_max = max_bytes
        .unwrap_or(SIDECAR_LOG_READ_DEFAULT_BYTES)
        .min(SIDECAR_LOG_READ_HARD_MAX_BYTES);

    struct Candidate {
        which: &'static str,
        active_path: PathBuf,
        backup_path: PathBuf,
        active_len: u64,
        backup_len: u64,
    }

    let mut candidates = Vec::with_capacity(SIDEKICKS.len());
    for &(which, _) in SIDEKICKS {
        let (active_path, backup_path) = sidecar_log_paths(log_dir, which)?;
        let active_len = if ensure_safe_log_file_path(log_dir, &active_path, true)? {
            fs::metadata(&active_path).map(|m| m.len()).unwrap_or(0)
        } else {
            0
        };
        let backup_len = if ensure_safe_log_file_path(log_dir, &backup_path, true)? {
            fs::metadata(&backup_path).map(|m| m.len()).unwrap_or(0)
        } else {
            0
        };
        candidates.push(Candidate {
            which,
            active_path,
            backup_path,
            active_len,
            backup_len,
        });
    }

    let totals: Vec<u64> = candidates
        .iter()
        .map(|c| c.active_len.saturating_add(c.backup_len))
        .collect();
    let budgets = allocate_log_budgets(&totals, effective_max);

    let mut logs = Vec::with_capacity(candidates.len());
    let mut total_returned_bytes = 0usize;

    for (cand, (&total_bytes, &budget)) in candidates
        .iter()
        .zip(totals.iter().zip(budgets.iter()))
    {
        if total_bytes == 0 {
            logs.push(SidecarLogEntry {
                which: cand.which.to_string(),
                content: String::new(),
                total_bytes: 0,
                returned_bytes: 0,
                truncated: false,
            });
            continue;
        }
        if budget == 0 {
            logs.push(SidecarLogEntry {
                which: cand.which.to_string(),
                content: String::new(),
                total_bytes,
                returned_bytes: 0,
                truncated: true,
            });
            continue;
        }

        let active_bytes = if cand.active_len > 0 {
            read_file_tail_bytes(&cand.active_path, budget)?
        } else {
            Vec::new()
        };
        let remaining_for_backup = budget.saturating_sub(active_bytes.len());
        let mut combined = if remaining_for_backup > 0 && cand.backup_len > 0 {
            let mut bak = read_file_tail_bytes(&cand.backup_path, remaining_for_backup)?;
            bak.extend_from_slice(&active_bytes);
            bak
        } else {
            active_bytes
        };

        let raw_truncated = (combined.len() as u64) < total_bytes;
        if combined.len() > budget {
            let cut = combined.len() - budget;
            combined.drain(..cut);
        }

        let decoded = decode_tail_utf8_lossy(&combined);
        let sanitized = sanitize_log_text(&decoded);
        let (content, post_truncated) = truncate_tail_utf8(&sanitized, budget);
        let returned_bytes = content.len();
        total_returned_bytes += returned_bytes;

        logs.push(SidecarLogEntry {
            which: cand.which.to_string(),
            content,
            total_bytes,
            returned_bytes,
            truncated: raw_truncated || post_truncated,
        });
    }

    Ok(SidecarLogsPayload {
        max_bytes: effective_max,
        total_returned_bytes,
        logs,
    })
}

/// 有界只读本应用侧车日志（自动脱敏、防路径穿越/符号链接逃逸，供诊断包挂载）
#[tauri::command]
fn read_sidecar_logs(max_bytes: Option<usize>) -> Result<SidecarLogsPayload, String> {
    read_sidecar_logs_from_dir(&sidecar_log_dir(), max_bytes)
}

// ---- 更新通道（§10.13 扩展:stable 稳定 / beta 抢先——对应 stable/beta 分支构建）----
// JS 插件的 check() 不支持运行时换端点——通道选择在 Rust 侧按通道构造 endpoints。
// ROBOATC_UPDATER_ENDPOINT_OVERRIDE（兼容旧 GH_UPDATER_ENDPOINT_OVERRIDE）环境变量可整体覆盖端点（仅本机链路测试用;发布不设）。
const ENDPOINT_STABLE: &str =
    "https://github.com/LYT259/RoboATC/releases/latest/download/latest.json";
const ENDPOINT_BETA: &str =
    "https://github.com/LYT259/RoboATC/releases/download/beta/latest.json";

fn normalize_update_channel(channel: &str) -> &'static str {
    if channel == "beta" {
        "beta"
    } else {
        "stable"
    }
}

fn updater_endpoints(channel: &str) -> Result<Vec<tauri::Url>, String> {
    let base = std::env::var("ROBOATC_UPDATER_ENDPOINT_OVERRIDE")
        .or_else(|_| std::env::var("GH_UPDATER_ENDPOINT_OVERRIDE"))
        .unwrap_or_else(|_| {
            if normalize_update_channel(channel) == "beta" {
                ENDPOINT_BETA.to_string()
            } else {
                ENDPOINT_STABLE.to_string()
            }
        });
    let url = tauri::Url::parse(&base).map_err(|e| format!("updater 端点 URL 无效: {e}"))?;
    Ok(vec![url])
}

struct CachedUpdate<T> {
    channel: String,
    endpoint: String,
    checked_at: Instant,
    update: T,
}

/// 更新检查单槽缓存：避免 `updater_check_channel` 后紧跟 `updater_install_channel` 重复发起一次远端 `check()`
struct UpdateCache<T> {
    slot: Mutex<Option<CachedUpdate<T>>>,
}

impl<T> UpdateCache<T> {
    fn new() -> Self {
        Self {
            slot: Mutex::new(None),
        }
    }

    fn store(&self, channel: &str, endpoint: &str, update: T, now: Instant) {
        let mut guard = lock_or_recover(&self.slot);
        *guard = Some(CachedUpdate {
            channel: normalize_update_channel(channel).to_string(),
            endpoint: endpoint.to_string(),
            checked_at: now,
            update,
        });
    }

    fn clear(&self) {
        let mut guard = lock_or_recover(&self.slot);
        *guard = None;
    }

    fn take_valid(
        &self,
        channel: &str,
        endpoint: &str,
        now: Instant,
        ttl: Duration,
    ) -> Option<T> {
        let norm_channel = normalize_update_channel(channel);
        let mut guard = lock_or_recover(&self.slot);
        let valid = guard.as_ref().is_some_and(|c| {
            c.channel == norm_channel
                && c.endpoint == endpoint
                && now.saturating_duration_since(c.checked_at) <= ttl
        });
        if valid {
            guard.take().map(|c| c.update)
        } else {
            None
        }
    }
}

type PendingUpdateCache = UpdateCache<tauri_plugin_updater::Update>;

/// 按通道检查更新；None = 已是最新；发现更新时缓存供随后的 `updater_install_channel` 直接复用
#[tauri::command]
async fn updater_check_channel(
    app: AppHandle,
    channel: String,
) -> Result<Option<UpdateFound>, String> {
    use tauri_plugin_updater::UpdaterExt;
    let endpoints = updater_endpoints(&channel)?;
    let endpoint_key = endpoints[0].to_string();
    let updater = app
        .updater_builder()
        .endpoints(endpoints)
        .map_err(|e| e.to_string())?
        .no_proxy() // 本机 TUN/系统代理会劫持 localhost 与 GitHub 直连——更新链路一律直连
        .build()
        .map_err(|e| e.to_string())?;
    let update = updater.check().await.map_err(|e| e.to_string())?;
    let cache = app.state::<PendingUpdateCache>();
    match update {
        Some(u) => {
            let found = UpdateFound {
                version: u.version.clone(),
                notes: u.body.clone(),
            };
            cache.store(&channel, &endpoint_key, u, Instant::now());
            Ok(Some(found))
        }
        None => {
            cache.clear();
            Ok(None)
        }
    }
}

#[derive(serde::Serialize)]
struct UpdateFound {
    version: String,
    notes: Option<String>,
}

/// 按通道下载并安装（优先复用 `updater_check_channel` 缓存的 Update 对象，消除重复 `check()`；
/// 进度经 `updater://progress` 事件推送；装完由前端 relaunch）
#[tauri::command]
async fn updater_install_channel(app: AppHandle, channel: String) -> Result<(), String> {
    use tauri::Emitter;
    use tauri_plugin_updater::UpdaterExt;
    let endpoints = updater_endpoints(&channel)?;
    let endpoint_key = endpoints[0].to_string();
    let cached = {
        let cache = app.state::<PendingUpdateCache>();
        cache.take_valid(&channel, &endpoint_key, Instant::now(), UPDATER_CACHE_TTL)
    };
    let update = match cached {
        Some(u) => u,
        None => {
            let updater = app
                .updater_builder()
                .endpoints(endpoints)
                .map_err(|e| e.to_string())?
                .no_proxy()
                .build()
                .map_err(|e| e.to_string())?;
            updater
                .check()
                .await
                .map_err(|e| e.to_string())?
                .ok_or("检查时未发现新版本（可能刚被安装）")?
        }
    };
    let mut downloaded: u64 = 0;
    let mut total: u64 = 0;
    let bytes = update
        .download(
            &mut |chunk: usize, content_length: Option<u64>| {
                if let Some(t) = content_length {
                    total = t;
                }
                downloaded += chunk as u64;
                let pct = if total > 0 {
                    Some((downloaded * 100 / total) as u8)
                } else {
                    None
                };
                let _ = app.emit("updater://progress", pct);
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    update.install(bytes).map_err(|e| e.to_string())?;
    Ok(())
}

/// 读进程环境变量（前端无 process.env;测试钩子 ROBOATC_UPDATER_* 用）
#[tauri::command]
fn env_flag(name: String) -> Option<String> {
    std::env::var(name).ok()
}

#[tauri::command]
fn backend_start(app: AppHandle, which: String) -> Result<(), String> {
    spawn_backend(&app, &which)
}

#[tauri::command]
fn backend_stop(app: AppHandle, which: String) -> Result<(), String> {
    stop_backend(&app, &which)
}

#[tauri::command]
fn backend_status(app: AppHandle) -> Result<Vec<BackendStatus>, String> {
    let procs = app.state::<ProcMap>();
    let mut map = lock_or_recover(&procs);
    // 回收已自行退出的子进程（retain + try_wait 完成收割，无僵尸）
    map.retain(|_k, p| matches!(p.child.try_wait(), Ok(None)));
    Ok(SIDEKICKS
        .iter()
        .map(|(key, _)| BackendStatus {
            which: key.to_string(),
            running: map.contains_key(*key),
            uptime_secs: map
                .get(*key)
                .map(|p| p.started.elapsed().as_secs())
                .unwrap_or(0),
        })
        .collect())
}

#[derive(serde::Serialize)]
struct BackendStatus {
    which: String,
    running: bool,
    uptime_secs: u64,
}

// ---- 窗口浅/深主题同步（macOS 标题栏、系统弹窗与菜单外观）----

fn parse_window_theme(theme: &str) -> Result<Option<tauri::Theme>, String> {
    match theme.trim().to_ascii_lowercase().as_str() {
        "light" => Ok(Some(tauri::Theme::Light)),
        "dark" => Ok(Some(tauri::Theme::Dark)),
        "system" | "auto" => Ok(None),
        other => Err(format!(
            "不支持的窗口主题 '{other}'（仅支持 light / dark / system）"
        )),
    }
}

/// 同步系统窗口与 macOS 标题栏/原生弹窗的浅深外观（支持 `light` / `dark` / `system` / `auto`）
#[tauri::command]
fn set_window_theme(app: AppHandle, theme: String) -> Result<(), String> {
    let parsed = parse_window_theme(&theme)?;
    app.set_theme(parsed);
    for window in app.webview_windows().values() {
        window.set_theme(parsed).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Dock 图标运行时覆盖（2026-11-17，应用图标三态偏好 iconPref.ts）。
/// 网页侧把 (dark) 传进来,这里只从固定白名单取 bundled 资源名——不接受
/// 调用方路径;固定浅/深由网页侧直接传对应值,'auto' 由网页侧跟随系统
/// 外观每次翻转重推,所以本命令无需感知系统状态。缺文件或非 macOS
/// 主机静默 no-op——bundle 的 Assets.car(AppIcon.icon 浅/深目录)兜底。
fn dock_icon_resource(dark: bool) -> &'static str {
    if dark {
        "icon-night.png"
    } else {
        "icon-day.png"
    }
}

#[tauri::command]
fn set_dock_icon(app: AppHandle, dark: bool) -> Result<(), String> {
    let name = dock_icon_resource(dark);
    #[cfg(target_os = "macos")]
    {
        let path = app
            .path()
            .resource_dir()
            .map_err(|e| e.to_string())?
            .join("icons")
            .join(name);
        if !path.is_file() {
            return Ok(());
        }
        app.run_on_main_thread(move || apply_dock_icon(&path))
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, name);
    Ok(())
}

/// AppKit 调用必须留在主线程;marker 证明在场并携带 alloc
/// （objc2 0.6 把分配绑在 main-thread marker 上——与 PathBlender 同版实测组合）。
#[cfg(target_os = "macos")]
fn apply_dock_icon(path: &Path) {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::NSString;
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let ns_path = NSString::from_str(&path.to_string_lossy());
    let allocated = mtm.alloc::<NSImage>();
    let image = NSImage::initWithContentsOfFile(allocated, &ns_path);
    if let Some(image) = image {
        unsafe {
            NSApplication::sharedApplication(mtm).setApplicationIconImage(Some(&image));
        }
    }
}

// ---- 原生菜单多语言字典（与前端 langs.ts 10 语口径对齐；版权年份 2027）----

struct NativeMenuStrings {
    about: &'static str,
    about_copyright: &'static str,
    check_update: &'static str,
    preferences: &'static str,
    services: &'static str,
    hide: &'static str,
    hide_others: &'static str,
    show_all: &'static str,
    quit: &'static str,
    file_menu: &'static str,
    file_new: &'static str,
    file_open: &'static str,
    file_save_bundle: &'static str,
    file_import_json: &'static str,
    file_export_json: &'static str,
    file_export_choreo: &'static str,
    file_export_pp: &'static str,
    file_export_ghost: &'static str,
    file_import_replay: &'static str,
    file_import_field: &'static str,
    file_connect: &'static str,
    file_disconnect: &'static str,
    edit_menu: &'static str,
    edit_undo: &'static str,
    edit_redo: &'static str,
    edit_cut: &'static str,
    edit_copy: &'static str,
    edit_paste: &'static str,
    edit_select_all: &'static str,
    window_menu: &'static str,
    window_minimize: &'static str,
    window_close: &'static str,
    help_menu: &'static str,
    help_docs: &'static str,
    help_issues: &'static str,
}

const MENU_ZH_CN: NativeMenuStrings = NativeMenuStrings {
    about: "关于 RoboATC",
    about_copyright: "© 2027 LYT259 · Apache-2.0 · 第三方声明见仓库 NOTICE.md",
    check_update: "检查更新…",
    preferences: "偏好设置…",
    services: "服务",
    hide: "隐藏 RoboATC",
    hide_others: "隐藏其他",
    show_all: "全部显示",
    quit: "退出 RoboATC",
    file_menu: "文件",
    file_new: "新建工程",
    file_open: "打开工程…",
    file_save_bundle: "存配置包",
    file_import_json: "导入路径 JSON…",
    file_export_json: "导出路径 JSON",
    file_export_choreo: "导出 Choreo (.traj)",
    file_export_pp: "导出 PathPlanner (.path)",
    file_export_ghost: "导出 GhostAuto",
    file_import_replay: "导入回放文件…",
    file_import_field: "导入场地…",
    file_connect: "连接机器…",
    file_disconnect: "断开全部机器",
    edit_menu: "编辑",
    edit_undo: "撤销",
    edit_redo: "重做",
    edit_cut: "剪切",
    edit_copy: "拷贝",
    edit_paste: "粘贴",
    edit_select_all: "全选",
    window_menu: "窗口",
    window_minimize: "最小化",
    window_close: "关闭窗口",
    help_menu: "帮助",
    help_docs: "RoboATC 文档",
    help_issues: "报告问题 / 反馈",
};

const MENU_ZH_TW: NativeMenuStrings = NativeMenuStrings {
    about: "關於 RoboATC",
    about_copyright: "© 2027 LYT259 · Apache-2.0 · 第三方聲明詳見儲存庫 NOTICE.md",
    check_update: "檢查更新…",
    preferences: "偏好設定…",
    services: "服務",
    hide: "隱藏 RoboATC",
    hide_others: "隱藏其他",
    show_all: "全部顯示",
    quit: "結束 RoboATC",
    file_menu: "檔案",
    file_new: "新增專案",
    file_open: "開啟專案…",
    file_save_bundle: "儲存設定包",
    file_import_json: "匯入路徑 JSON…",
    file_export_json: "匯出路徑 JSON",
    file_export_choreo: "匯出 Choreo (.traj)",
    file_export_pp: "匯出 PathPlanner (.path)",
    file_export_ghost: "匯出 GhostAuto",
    file_import_replay: "匯入回放檔…",
    file_import_field: "匯入場地…",
    file_connect: "連線機器…",
    file_disconnect: "中斷全部機器",
    edit_menu: "編輯",
    edit_undo: "復原",
    edit_redo: "重做",
    edit_cut: "剪下",
    edit_copy: "拷貝",
    edit_paste: "貼上",
    edit_select_all: "全選",
    window_menu: "視窗",
    window_minimize: "縮到最小",
    window_close: "關閉視窗",
    help_menu: "說明",
    help_docs: "RoboATC 文件",
    help_issues: "回報問題 / 意見回饋",
};

const MENU_ZH_HK: NativeMenuStrings = NativeMenuStrings {
    about: "關於 RoboATC",
    about_copyright: "© 2027 LYT259 · Apache-2.0 · 第三方聲明見儲存庫 NOTICE.md",
    check_update: "檢查更新…",
    preferences: "偏好設定…",
    services: "服務",
    hide: "隱藏 RoboATC",
    hide_others: "隱藏其他",
    show_all: "全部顯示",
    quit: "結束 RoboATC",
    file_menu: "檔案",
    file_new: "新增項目",
    file_open: "開啟項目…",
    file_save_bundle: "儲存配置包",
    file_import_json: "匯入路徑 JSON…",
    file_export_json: "匯出路徑 JSON",
    file_export_choreo: "匯出 Choreo (.traj)",
    file_export_pp: "匯出 PathPlanner (.path)",
    file_export_ghost: "匯出 GhostAuto",
    file_import_replay: "匯入回放檔案…",
    file_import_field: "匯入場地…",
    file_connect: "連接機器…",
    file_disconnect: "斷開全部機器",
    edit_menu: "編輯",
    edit_undo: "還原",
    edit_redo: "重做",
    edit_cut: "剪下",
    edit_copy: "複製",
    edit_paste: "貼上",
    edit_select_all: "全選",
    window_menu: "視窗",
    window_minimize: "最小化",
    window_close: "關閉視窗",
    help_menu: "說明",
    help_docs: "RoboATC 說明文件",
    help_issues: "回報問題 / 意見反饋",
};

const MENU_EN_US: NativeMenuStrings = NativeMenuStrings {
    about: "About RoboATC",
    about_copyright: "© 2027 LYT259 · Apache-2.0 · Third-party notices in NOTICE.md",
    check_update: "Check for Updates…",
    preferences: "Settings…",
    services: "Services",
    hide: "Hide RoboATC",
    hide_others: "Hide Others",
    show_all: "Show All",
    quit: "Quit RoboATC",
    file_menu: "File",
    file_new: "New Project",
    file_open: "Open Project…",
    file_save_bundle: "Save Show Bundle",
    file_import_json: "Import Paths JSON…",
    file_export_json: "Export Paths JSON",
    file_export_choreo: "Export Choreo (.traj)",
    file_export_pp: "Export PathPlanner (.path)",
    file_export_ghost: "Export GhostAuto",
    file_import_replay: "Import Replay…",
    file_import_field: "Import Field…",
    file_connect: "Connect Robots…",
    file_disconnect: "Disconnect All Robots",
    edit_menu: "Edit",
    edit_undo: "Undo",
    edit_redo: "Redo",
    edit_cut: "Cut",
    edit_copy: "Copy",
    edit_paste: "Paste",
    edit_select_all: "Select All",
    window_menu: "Window",
    window_minimize: "Minimize",
    window_close: "Close Window",
    help_menu: "Help",
    help_docs: "RoboATC Documentation",
    help_issues: "Report Issue / Feedback",
};

const MENU_FR_CA: NativeMenuStrings = NativeMenuStrings {
    about: "À propos de RoboATC",
    about_copyright: "© 2027 LYT259 · Apache-2.0 · Avis tiers dans NOTICE.md",
    check_update: "Rechercher des mises à jour…",
    preferences: "Préférences…",
    services: "Services",
    hide: "Masquer RoboATC",
    hide_others: "Masquer les autres",
    show_all: "Tout afficher",
    quit: "Quitter RoboATC",
    file_menu: "Fichier",
    file_new: "Nouveau projet",
    file_open: "Ouvrir un projet…",
    file_save_bundle: "Enregistrer le lot",
    file_import_json: "Importer JSON de trajectoires…",
    file_export_json: "Exporter JSON de trajectoires",
    file_export_choreo: "Exporter Choreo (.traj)",
    file_export_pp: "Exporter PathPlanner (.path)",
    file_export_ghost: "Exporter GhostAuto",
    file_import_replay: "Importer une lecture…",
    file_import_field: "Importer un terrain…",
    file_connect: "Connecter les robots…",
    file_disconnect: "Déconnecter tous les robots",
    edit_menu: "Édition",
    edit_undo: "Annuler",
    edit_redo: "Rétablir",
    edit_cut: "Couper",
    edit_copy: "Copier",
    edit_paste: "Coller",
    edit_select_all: "Tout sélectionner",
    window_menu: "Fenêtre",
    window_minimize: "Réduire",
    window_close: "Fermer la fenêtre",
    help_menu: "Aide",
    help_docs: "Documentation RoboATC",
    help_issues: "Signaler un problème",
};

const MENU_HE_IL: NativeMenuStrings = NativeMenuStrings {
    about: "אודות RoboATC",
    about_copyright: "© 2027 LYT259 · Apache-2.0 · הודעות צד שלישי ב-NOTICE.md",
    check_update: "בדוק עדכונים…",
    preferences: "העדפות…",
    services: "שירותים",
    hide: "הסתר את RoboATC",
    hide_others: "הסתר אחרים",
    show_all: "הצג הכל",
    quit: "צא מ-RoboATC",
    file_menu: "קובץ",
    file_new: "פרויקט חדש",
    file_open: "פתח פרויקט…",
    file_save_bundle: "שמור חבילת מופע",
    file_import_json: "ייבא מסלולי JSON…",
    file_export_json: "ייצא מסלולי JSON",
    file_export_choreo: "ייצא Choreo (.traj)",
    file_export_pp: "ייצא PathPlanner (.path)",
    file_export_ghost: "ייצא GhostAuto",
    file_import_replay: "ייבא הקלטת שידור חוזר…",
    file_import_field: "ייבא מגרש…",
    file_connect: "חבר רובוטים…",
    file_disconnect: "נתק את כל הרובוטים",
    edit_menu: "עריכה",
    edit_undo: "ביטול",
    edit_redo: "שחזור",
    edit_cut: "גזור",
    edit_copy: "העתק",
    edit_paste: "הדבק",
    edit_select_all: "בחר הכל",
    window_menu: "חלון",
    window_minimize: "מזער",
    window_close: "סגור חלון",
    help_menu: "עזרה",
    help_docs: "תיעוד RoboATC",
    help_issues: "דווח על בעיה / משוב",
};

const MENU_JA_JP: NativeMenuStrings = NativeMenuStrings {
    about: "RoboATC について",
    about_copyright: "© 2027 LYT259 · Apache-2.0 · サードパーティ表記は NOTICE.md を参照",
    check_update: "アップデートを確認…",
    preferences: "環境設定…",
    services: "サービス",
    hide: "RoboATC を隠す",
    hide_others: "ほかを隠す",
    show_all: "すべてを表示",
    quit: "RoboATC を終了",
    file_menu: "ファイル",
    file_new: "新規プロジェクト",
    file_open: "プロジェクトを開く…",
    file_save_bundle: "ショーバンドルを保存",
    file_import_json: "パス JSON を読み込み…",
    file_export_json: "パス JSON を書き出し",
    file_export_choreo: "Choreo (.traj) を書き出し",
    file_export_pp: "PathPlanner (.path) を書き出し",
    file_export_ghost: "GhostAuto を書き出し",
    file_import_replay: "リプレイを読み込み…",
    file_import_field: "フィールドを読み込み…",
    file_connect: "ロボットに接続…",
    file_disconnect: "すべてのロボットを切断",
    edit_menu: "編集",
    edit_undo: "元に戻す",
    edit_redo: "やり直し",
    edit_cut: "カット",
    edit_copy: "コピー",
    edit_paste: "ペースト",
    edit_select_all: "すべてを選択",
    window_menu: "ウインドウ",
    window_minimize: "しまう",
    window_close: "ウインドウを閉じる",
    help_menu: "ヘルプ",
    help_docs: "RoboATC ドキュメント",
    help_issues: "問題を報告 / フィードバック",
};

const MENU_PT_BR: NativeMenuStrings = NativeMenuStrings {
    about: "Sobre o RoboATC",
    about_copyright: "© 2027 LYT259 · Apache-2.0 · Avisos de terceiros em NOTICE.md",
    check_update: "Verificar atualizações…",
    preferences: "Preferências…",
    services: "Serviços",
    hide: "Ocultar RoboATC",
    hide_others: "Ocultar outros",
    show_all: "Mostrar tudo",
    quit: "Encerrar RoboATC",
    file_menu: "Arquivo",
    file_new: "Novo projeto",
    file_open: "Abrir projeto…",
    file_save_bundle: "Salvar pacote do show",
    file_import_json: "Importar trajetórias JSON…",
    file_export_json: "Exportar trajetórias JSON",
    file_export_choreo: "Exportar Choreo (.traj)",
    file_export_pp: "Exportar PathPlanner (.path)",
    file_export_ghost: "Exportar GhostAuto",
    file_import_replay: "Importar replay…",
    file_import_field: "Importar campo…",
    file_connect: "Conectar robôs…",
    file_disconnect: "Desconectar todos os robôs",
    edit_menu: "Editar",
    edit_undo: "Desfazer",
    edit_redo: "Refazer",
    edit_cut: "Recortar",
    edit_copy: "Copiar",
    edit_paste: "Colar",
    edit_select_all: "Selecionar tudo",
    window_menu: "Janela",
    window_minimize: "Minimizar",
    window_close: "Fechar janela",
    help_menu: "Ajuda",
    help_docs: "Documentação RoboATC",
    help_issues: "Relatar problema / Feedback",
};

const MENU_ES_MX: NativeMenuStrings = NativeMenuStrings {
    about: "Acerca de RoboATC",
    about_copyright: "© 2027 LYT259 · Apache-2.0 · Avisos de terceros en NOTICE.md",
    check_update: "Buscar actualizaciones…",
    preferences: "Preferencias…",
    services: "Servicios",
    hide: "Ocultar RoboATC",
    hide_others: "Ocultar otros",
    show_all: "Mostrar todo",
    quit: "Salir de RoboATC",
    file_menu: "Archivo",
    file_new: "Nuevo proyecto",
    file_open: "Abrir proyecto…",
    file_save_bundle: "Guardar paquete del show",
    file_import_json: "Importar rutas JSON…",
    file_export_json: "Exportar rutas JSON",
    file_export_choreo: "Exportar Choreo (.traj)",
    file_export_pp: "Exportar PathPlanner (.path)",
    file_export_ghost: "Exportar GhostAuto",
    file_import_replay: "Importar reproducción…",
    file_import_field: "Importar campo…",
    file_connect: "Conectar robots…",
    file_disconnect: "Desconectar todos los robots",
    edit_menu: "Edición",
    edit_undo: "Deshacer",
    edit_redo: "Rehacer",
    edit_cut: "Cortar",
    edit_copy: "Copiar",
    edit_paste: "Pegar",
    edit_select_all: "Seleccionar todo",
    window_menu: "Ventana",
    window_minimize: "Minimizar",
    window_close: "Cerrar ventana",
    help_menu: "Ayuda",
    help_docs: "Documentación de RoboATC",
    help_issues: "Reportar problema / Comentarios",
};

const MENU_TR_TR: NativeMenuStrings = NativeMenuStrings {
    about: "RoboATC Hakkında",
    about_copyright: "© 2027 LYT259 · Apache-2.0 · Üçüncü taraf bildirimleri: NOTICE.md",
    check_update: "Güncellemeleri Denetle…",
    preferences: "Ayarlar…",
    services: "Hizmetler",
    hide: "RoboATC Uygulamasını Gizle",
    hide_others: "Diğerlerini Gizle",
    show_all: "Tümünü Göster",
    quit: "RoboATC Uygulamasından Çık",
    file_menu: "Dosya",
    file_new: "Yeni Proje",
    file_open: "Proje Aç…",
    file_save_bundle: "Gösteri Paketini Kaydet",
    file_import_json: "Yol JSON İçe Aktar…",
    file_export_json: "Yol JSON Dışa Aktar",
    file_export_choreo: "Choreo (.traj) Dışa Aktar",
    file_export_pp: "PathPlanner (.path) Dışa Aktar",
    file_export_ghost: "GhostAuto Dışa Aktar",
    file_import_replay: "Tekrar Kaydı İçe Aktar…",
    file_import_field: "Saha İçe Aktar…",
    file_connect: "Robotlara Bağlan…",
    file_disconnect: "Tüm Robotların Bağlantısını Kes",
    edit_menu: "Düzen",
    edit_undo: "Geri Al",
    edit_redo: "Yinele",
    edit_cut: "Kes",
    edit_copy: "Kopyala",
    edit_paste: "Yapıştır",
    edit_select_all: "Tümünü Seç",
    window_menu: "Pencere",
    window_minimize: "Simge Durumuna Küçült",
    window_close: "Pencereyi Kapat",
    help_menu: "Yardım",
    help_docs: "RoboATC Belgeleri",
    help_issues: "Sorun Bildir / Geri Bildirim",
};

/// BCP-47 归一化（与前端 `langs.ts` 的 detectLang 口径一致：精确匹配 → 地区/脚本 → 主语言 → en-US）
fn normalize_menu_lang(lang: &str) -> &'static str {
    let norm = lang.trim().replace('_', "-").to_ascii_lowercase();
    if norm.is_empty() {
        return "en-US";
    }
    let parts: Vec<&str> = norm.split('-').filter(|p| !p.is_empty()).collect();
    let base = *parts.first().unwrap_or(&"");
    match base {
        "zh" => {
            if parts.iter().any(|&p| p == "hk" || p == "mo") {
                "zh-HK"
            } else if parts
                .iter()
                .any(|&p| p == "tw" || p == "hant" || p == "hanthk" || p == "hantmo")
            {
                "zh-TW"
            } else {
                "zh-CN"
            }
        }
        "en" => "en-US",
        "fr" => "fr-CA",
        "he" | "iw" => "he-IL",
        "ja" => "ja-JP",
        "pt" => "pt-BR",
        "es" => "es-MX",
        "tr" => "tr-TR",
        _ => "en-US",
    }
}

fn menu_strings_for_lang(lang: &str) -> &'static NativeMenuStrings {
    match normalize_menu_lang(lang) {
        "zh-CN" => &MENU_ZH_CN,
        "zh-TW" => &MENU_ZH_TW,
        "zh-HK" => &MENU_ZH_HK,
        "fr-CA" => &MENU_FR_CA,
        "he-IL" => &MENU_HE_IL,
        "ja-JP" => &MENU_JA_JP,
        "pt-BR" => &MENU_PT_BR,
        "es-MX" => &MENU_ES_MX,
        "tr-TR" => &MENU_TR_TR,
        _ => &MENU_EN_US,
    }
}

/// 按当前语言构建原生菜单栏。
///
/// 快捷键防冲突边界：
/// - `preferences` 不再绑定原生 `CmdOrCtrl+,`，避免与前端 `App.tsx` 的 `Cmd+,` 开关监听双触发；
///   点击菜单项仍派发 `menu:preferences` 事件。
/// - `edit-undo` / `edit-redo` 使用无快捷键自定义项并派发 `menu:edit`，避免 macOS AppKit 预定义
///   `Undo/Redo` 菜单拦截 `⌘Z`/`⇧⌘Z` 导致路径编排 SVG 画布撤销失效；同时保留原生 `Cut/Copy/Paste/SelectAll`
///   保障系统剪贴板快捷键正常。
fn build_native_menu(
    app: &AppHandle,
    lang: &str,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, MenuBuilder, MenuItem, PredefinedMenuItem, SubmenuBuilder};
    let s = menu_strings_for_lang(lang);

    let about = PredefinedMenuItem::about(
        app,
        Some(s.about),
        Some(AboutMetadata {
            version: Some(app.package_info().version.to_string()),
            copyright: Some(s.about_copyright.into()),
            ..Default::default()
        }),
    )?;
    let check_update = MenuItem::with_id(app, "check-update", s.check_update, true, None::<&str>)?;
    let preferences = MenuItem::with_id(app, "preferences", s.preferences, true, None::<&str>)?;
    let services = PredefinedMenuItem::services(app, Some(s.services))?;
    let hide = PredefinedMenuItem::hide(app, Some(s.hide))?;
    let hide_others = PredefinedMenuItem::hide_others(app, Some(s.hide_others))?;
    let show_all = PredefinedMenuItem::show_all(app, Some(s.show_all))?;
    let quit = PredefinedMenuItem::quit(app, Some(s.quit))?;

    let app_menu = SubmenuBuilder::new(app, "RoboATC")
        .item(&about)
        .item(&check_update)
        .item(&preferences)
        .separator()
        .item(&services)
        .separator()
        .item(&hide)
        .item(&hide_others)
        .item(&show_all)
        .separator()
        .item(&quit)
        .build()?;

    let file_new = MenuItem::with_id(app, "file-new", s.file_new, true, Some("CmdOrCtrl+N"))?;
    let file_open = MenuItem::with_id(app, "file-open", s.file_open, true, Some("CmdOrCtrl+O"))?;
    let file_save_bundle = MenuItem::with_id(
        app,
        "file-save-bundle",
        s.file_save_bundle,
        true,
        Some("CmdOrCtrl+S"),
    )?;
    let file_import_json =
        MenuItem::with_id(app, "file-import-json", s.file_import_json, true, None::<&str>)?;
    let file_export_json =
        MenuItem::with_id(app, "file-export-json", s.file_export_json, true, None::<&str>)?;
    let file_export_choreo = MenuItem::with_id(
        app,
        "file-export-choreo",
        s.file_export_choreo,
        true,
        None::<&str>,
    )?;
    let file_export_pp =
        MenuItem::with_id(app, "file-export-pp", s.file_export_pp, true, None::<&str>)?;
    let file_export_ghost = MenuItem::with_id(
        app,
        "file-export-ghost",
        s.file_export_ghost,
        true,
        None::<&str>,
    )?;
    let file_import_replay = MenuItem::with_id(
        app,
        "file-import-replay",
        s.file_import_replay,
        true,
        None::<&str>,
    )?;
    let file_import_field = MenuItem::with_id(
        app,
        "file-import-field",
        s.file_import_field,
        true,
        None::<&str>,
    )?;
    let file_connect =
        MenuItem::with_id(app, "file-connect", s.file_connect, true, Some("CmdOrCtrl+K"))?;
    let file_disconnect =
        MenuItem::with_id(app, "file-disconnect", s.file_disconnect, true, None::<&str>)?;

    let file_menu = SubmenuBuilder::new(app, s.file_menu)
        .item(&file_new)
        .item(&file_open)
        .separator()
        .item(&file_save_bundle)
        .separator()
        .item(&file_import_json)
        .item(&file_export_json)
        .item(&file_export_choreo)
        .item(&file_export_pp)
        .item(&file_export_ghost)
        .separator()
        .item(&file_import_replay)
        .item(&file_import_field)
        .separator()
        .item(&file_connect)
        .item(&file_disconnect)
        .build()?;

    let edit_undo = MenuItem::with_id(app, "edit-undo", s.edit_undo, true, None::<&str>)?;
    let edit_redo = MenuItem::with_id(app, "edit-redo", s.edit_redo, true, None::<&str>)?;
    let edit_cut = PredefinedMenuItem::cut(app, Some(s.edit_cut))?;
    let edit_copy = PredefinedMenuItem::copy(app, Some(s.edit_copy))?;
    let edit_paste = PredefinedMenuItem::paste(app, Some(s.edit_paste))?;
    let edit_select_all = PredefinedMenuItem::select_all(app, Some(s.edit_select_all))?;

    let edit_menu = SubmenuBuilder::new(app, s.edit_menu)
        .item(&edit_undo)
        .item(&edit_redo)
        .separator()
        .item(&edit_cut)
        .item(&edit_copy)
        .item(&edit_paste)
        .item(&edit_select_all)
        .build()?;

    let win_minimize = PredefinedMenuItem::minimize(app, Some(s.window_minimize))?;
    let win_close = PredefinedMenuItem::close_window(app, Some(s.window_close))?;
    let window_menu = SubmenuBuilder::new(app, s.window_menu)
        .item(&win_minimize)
        .separator()
        .item(&win_close)
        .build()?;

    let help_docs = MenuItem::with_id(app, "help-docs", s.help_docs, true, None::<&str>)?;
    let help_issues = MenuItem::with_id(app, "help-issues", s.help_issues, true, None::<&str>)?;
    let help_menu = SubmenuBuilder::new(app, s.help_menu)
        .item(&help_docs)
        .item(&help_issues)
        .build()?;

    MenuBuilder::new(app)
        .items(&[&app_menu, &file_menu, &edit_menu, &window_menu, &help_menu])
        .build()
}

/// 按前端当前语言动态刷新原生菜单栏文案（10 语支持）
#[tauri::command]
fn sync_native_menu(app: AppHandle, lang: String) -> Result<(), String> {
    let menu = build_native_menu(&app, &lang).map_err(|e| e.to_string())?;
    app.set_menu(menu).map_err(|e| e.to_string())?;
    Ok(())
}

/// RoboATC 演控台 Tauri 壳。
pub fn run() {
    let app = tauri::Builder::default()
        .on_menu_event(|app, event| {
            match event.id().as_ref() {
                // 菜单「检查更新…」→ 通知前端走 updater 手动检查（§10.13 补:菜单入口）
                "check-update" => {
                    let _ = tauri::Emitter::emit(app, "menu:check-update", ());
                }
                // 偏好设置(应用菜单,与检查更新同组)
                "preferences" => {
                    let _ = tauri::Emitter::emit(app, "menu:preferences", ());
                }
                // 编辑菜单撤销/重做（无原生快捷键，避免抢画布 ⌘Z/⇧⌘Z；点击菜单派发给前端）
                "edit-undo" => {
                    let _ = tauri::Emitter::emit(app, "menu:edit", "undo");
                }
                "edit-redo" => {
                    let _ = tauri::Emitter::emit(app, "menu:edit", "redo");
                }
                // 文件菜单:全部通知前端执行(导入导出/连接机器)
                "file-new"
                | "file-open"
                | "file-save-bundle"
                | "file-import-json"
                | "file-export-json"
                | "file-export-choreo"
                | "file-export-pp"
                | "file-export-ghost"
                | "file-import-replay"
                | "file-import-field"
                | "file-connect"
                | "file-disconnect" => {
                    let _ = tauri::Emitter::emit(app, "menu:file", event.id().as_ref());
                }
                // 帮助菜单 → 前端经 tauriBridge.openExternalUrl / shell 打开公开仓库页面
                "help-docs" => {
                    let _ = tauri::Emitter::emit(
                        app,
                        "menu:open-url",
                        "https://github.com/LYT259/RoboATC#roboatc",
                    );
                }
                "help-issues" => {
                    let _ = tauri::Emitter::emit(
                        app,
                        "menu:open-url",
                        "https://github.com/LYT259/RoboATC/issues",
                    );
                }
                _ => {}
            }
        })
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            // 初始原生菜单默认简体中文，前端挂载语言偏好后调用 sync_native_menu 即时刷新
            let menu = build_native_menu(app.handle(), "zh-CN")?;
            app.set_menu(menu)?;
            // SIGTERM/SIGINT 优雅退场(杀壳场景 sidecar 不随退——见 spawn_signal_exit_watcher 注释)
            spawn_signal_exit_watcher(app.handle().clone());
            Ok(())
        })
        .manage(ProcMap::new(HashMap::new()))
        .manage(PendingUpdateCache::new())
        .invoke_handler(tauri::generate_handler![
            backend_start,
            backend_stop,
            backend_status,
            updater_check_channel,
            updater_install_channel,
            env_flag,
            set_dock_icon,
            set_window_theme,
            read_sidecar_logs,
            sync_native_menu,
        ])
        .build(tauri::generate_context!())
        .expect("RoboATC 演控台启动失败");
    app.run(|app_handle, event| {
        // RunEvent::Exit 是应用退出的保证钩子（窗口 Destroyed 在 AppleScript/系统退出
        // 路径上不触发——实测曾留孤儿）;在此优雅停掉全部子进程。
        if let tauri::RunEvent::Exit = event {
            let procs = app_handle.state::<ProcMap>();
            let mut map = lock_or_recover(&procs);
            for (_, mut p) in map.drain() {
                terminate_gracefully(&mut p.child);
            }
        }
    });
}

// ---- 单元测试 ----
// env 是进程级全局，Rust 测试默认多线程并行——用互斥锁把动 env 的用例串行化。
#[cfg(test)]
mod tests {
    use super::{
        allocate_log_budgets, decode_tail_utf8_lossy, dock_icon_resource, menu_strings_for_lang,
        normalize_menu_lang, parse_window_theme, read_sidecar_logs_from_dir, sanitize_log_text,
        sidecar_log_paths, truncate_tail_utf8, updater_endpoints, RotatingLogWriter, UpdateCache,
        SIDECAR_LOG_READ_HARD_MAX_BYTES, UPDATER_CACHE_TTL,
    };
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, Instant};

    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

    struct TempTestDir(PathBuf);

    impl TempTestDir {
        fn new(tag: &str) -> Self {
            let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "roboatc-tauri-unit-{tag}-{}-{seq}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }
    }

    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn channel_selects_endpoint() {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        std::env::remove_var("ROBOATC_UPDATER_ENDPOINT_OVERRIDE");
        std::env::remove_var("GH_UPDATER_ENDPOINT_OVERRIDE");
        let stable = updater_endpoints("stable")
            .expect("stable 端点")
            .remove(0)
            .to_string();
        let beta = updater_endpoints("beta")
            .expect("beta 端点")
            .remove(0)
            .to_string();
        assert_eq!(
            stable,
            "https://github.com/LYT259/RoboATC/releases/latest/download/latest.json"
        );
        assert_eq!(
            beta,
            "https://github.com/LYT259/RoboATC/releases/download/beta/latest.json"
        );
        // 未知通道字符串（前端类型约束外的值）兜底落 stable,不 panic
        let unknown = updater_endpoints("garbage")
            .expect("未知通道兜底")
            .remove(0)
            .to_string();
        assert_eq!(unknown, stable);
    }

    #[test]
    fn endpoint_override_wins_for_both_channels() {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        std::env::remove_var("GH_UPDATER_ENDPOINT_OVERRIDE");
        std::env::set_var(
            "ROBOATC_UPDATER_ENDPOINT_OVERRIDE",
            "http://127.0.0.1:8787/latest.json",
        );
        let a = updater_endpoints("stable").unwrap().remove(0).to_string();
        let b = updater_endpoints("beta").unwrap().remove(0).to_string();
        std::env::remove_var("ROBOATC_UPDATER_ENDPOINT_OVERRIDE");
        assert_eq!(a, "http://127.0.0.1:8787/latest.json");
        assert_eq!(b, a, "override 生效时不分通道（本机链路实测语义）");
        // 兼容旧环境变量名
        std::env::set_var(
            "GH_UPDATER_ENDPOINT_OVERRIDE",
            "http://127.0.0.1:8788/latest.json",
        );
        let legacy = updater_endpoints("stable").unwrap().remove(0).to_string();
        std::env::remove_var("GH_UPDATER_ENDPOINT_OVERRIDE");
        assert_eq!(legacy, "http://127.0.0.1:8788/latest.json");
    }

    #[test]
    fn invalid_override_url_is_rejected_not_panicked() {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        std::env::remove_var("GH_UPDATER_ENDPOINT_OVERRIDE");
        for bad in ["not a url", "http://<bad>", ""] {
            std::env::set_var("ROBOATC_UPDATER_ENDPOINT_OVERRIDE", bad);
            assert!(
                updater_endpoints("stable").is_err(),
                "应拒绝无效端点: {bad:?}"
            );
        }
        std::env::remove_var("ROBOATC_UPDATER_ENDPOINT_OVERRIDE");
    }

    #[test]
    fn parse_window_theme_accepts_valid_modes_and_rejects_unknown() {
        assert_eq!(parse_window_theme("light"), Ok(Some(tauri::Theme::Light)));
        assert_eq!(parse_window_theme(" DARK "), Ok(Some(tauri::Theme::Dark)));
        assert_eq!(parse_window_theme("system"), Ok(None));
        assert_eq!(parse_window_theme("Auto"), Ok(None));
        assert!(parse_window_theme("sepia").is_err());
        assert!(parse_window_theme("").is_err());
    }

    #[test]
    fn dock_icon_resource_maps_both_modes() {
        assert_eq!(dock_icon_resource(false), "icon-day.png");
        assert_eq!(dock_icon_resource(true), "icon-night.png");
    }

    #[test]
    fn native_menu_lang_normalization_and_2027_copyright() {
        let cases = [
            ("zh-CN", "zh-CN"),
            ("zh_Hans", "zh-CN"),
            ("zh", "zh-CN"),
            ("zh-TW", "zh-TW"),
            ("zh-Hant", "zh-TW"),
            ("zh-HK", "zh-HK"),
            ("zh-MO", "zh-HK"),
            ("zh_Hant_MO", "zh-HK"),
            ("en-US", "en-US"),
            ("en-GB", "en-US"),
            ("fr-FR", "fr-CA"),
            ("he", "he-IL"),
            ("iw-IL", "he-IL"),
            ("ja", "ja-JP"),
            ("pt-PT", "pt-BR"),
            ("es-419", "es-MX"),
            ("tr", "tr-TR"),
            ("unknown-ZZ", "en-US"),
            ("", "en-US"),
        ];
        for (input, expected) in cases {
            assert_eq!(normalize_menu_lang(input), expected, "input={input}");
        }

        // 所有 10 门语言版权必须为 2027 且关键文案非空
        let all_langs = [
            "zh-CN", "zh-TW", "zh-HK", "en-US", "fr-CA", "he-IL", "ja-JP", "pt-BR", "es-MX",
            "tr-TR",
        ];
        for lang in all_langs {
            let s = menu_strings_for_lang(lang);
            assert!(
                s.about_copyright.contains("2027"),
                "{lang} 版权应为 2027: {}",
                s.about_copyright
            );
            assert!(
                !s.about_copyright.contains("2026"),
                "{lang} 不应残留 2026 版权"
            );
            assert!(!s.file_menu.is_empty());
            assert!(!s.edit_undo.is_empty());
            assert!(!s.edit_redo.is_empty());
            assert!(!s.preferences.is_empty());
            assert!(!s.help_docs.is_empty());
        }
        // 简/台/港菜单术语区分
        assert_ne!(
            menu_strings_for_lang("zh-CN").file_menu,
            menu_strings_for_lang("zh-TW").file_menu
        );
        assert_ne!(
            menu_strings_for_lang("zh-TW").file_new,
            menu_strings_for_lang("zh-HK").file_new
        );
    }

    #[test]
    fn update_cache_reuses_once_and_validates_channel_endpoint_ttl() {
        let cache = UpdateCache::<String>::new();
        let t0 = Instant::now();
        let ep_stable = "https://example.com/stable/latest.json";
        let ep_beta = "https://example.com/beta/latest.json";

        cache.store("stable", ep_stable, "v0.3.0".to_string(), t0);

        // 通道不匹配：不命中，也不消费
        assert_eq!(
            cache.take_valid("beta", ep_stable, t0 + Duration::from_secs(5), UPDATER_CACHE_TTL),
            None
        );
        // 端点不匹配：不命中，也不消费
        assert_eq!(
            cache.take_valid("stable", ep_beta, t0 + Duration::from_secs(5), UPDATER_CACHE_TTL),
            None
        );
        // TTL 过期：不命中
        assert_eq!(
            cache.take_valid(
                "stable",
                ep_stable,
                t0 + UPDATER_CACHE_TTL + Duration::from_secs(1),
                UPDATER_CACHE_TTL
            ),
            None
        );
        // 精确命中且单次消费（二次读取为 None）
        assert_eq!(
            cache.take_valid("stable", ep_stable, t0 + Duration::from_secs(10), UPDATER_CACHE_TTL),
            Some("v0.3.0".to_string())
        );
        assert_eq!(
            cache.take_valid("stable", ep_stable, t0 + Duration::from_secs(11), UPDATER_CACHE_TTL),
            None
        );

        // clear 立即清空
        cache.store("beta", ep_beta, "v0.3.1-beta.1".to_string(), t0);
        cache.clear();
        assert_eq!(
            cache.take_valid("beta", ep_beta, t0 + Duration::from_secs(1), UPDATER_CACHE_TTL),
            None
        );
    }

    #[test]
    fn rotating_log_writer_enforces_size_cap_and_rotation() {
        let tmp = TempTestDir::new("rotate");
        let cap: u64 = 64;
        let mut writer = RotatingLogWriter::open(&tmp.0, "sim", cap).expect("open writer");

        writer.write_chunk(&vec![b'A'; 40]).expect("write 1");
        assert_eq!(fs::metadata(tmp.0.join("sim.log")).unwrap().len(), 40);
        assert!(!tmp.0.join("sim.log.1").exists());

        // 再写 40 字节触发轮转：旧 40 字节进 sim.log.1，新 40 字节在 sim.log
        writer.write_chunk(&vec![b'B'; 40]).expect("write 2");
        assert_eq!(fs::metadata(tmp.0.join("sim.log.1")).unwrap().len(), 40);
        assert_eq!(fs::metadata(tmp.0.join("sim.log")).unwrap().len(), 40);
        assert_eq!(fs::read(tmp.0.join("sim.log.1")).unwrap(), vec![b'A'; 40]);
        assert_eq!(fs::read(tmp.0.join("sim.log")).unwrap(), vec![b'B'; 40]);

        // 单块超过 cap：轮转旧数据后只留末尾 cap 字节
        let mut huge = vec![b'C'; 50];
        huge.extend_from_slice(&vec![b'D'; 50]);
        writer.write_chunk(&huge).expect("write huge");
        let active = fs::read(tmp.0.join("sim.log")).unwrap();
        assert_eq!(active.len(), cap as usize);
        assert!(active.ends_with(&vec![b'D'; 50]));
        assert_eq!(fs::read(tmp.0.join("sim.log.1")).unwrap(), vec![b'B'; 40]);

        // 重启 reopen 将上次活跃日志归档至 .log.1 且开启新活跃文件
        drop(writer);
        let mut writer2 = RotatingLogWriter::open(&tmp.0, "sim", cap).expect("reopen writer");
        assert_eq!(fs::metadata(tmp.0.join("sim.log.1")).unwrap().len(), cap);
        assert_eq!(fs::metadata(tmp.0.join("sim.log")).unwrap().len(), 0);
        writer2.write_chunk(b"fresh-boot\n").expect("write 3");
        assert_eq!(fs::read(tmp.0.join("sim.log")).unwrap(), b"fresh-boot\n");
    }

    #[test]
    fn sidecar_log_paths_rejects_traversal_and_unknown_keys() {
        let tmp = TempTestDir::new("keys");
        assert!(sidecar_log_paths(&tmp.0, "sim").is_ok());
        assert!(sidecar_log_paths(&tmp.0, "multids").is_ok());
        assert!(sidecar_log_paths(&tmp.0, "radio").is_ok());
        for bad in ["", "../etc/passwd", "sim/../../a", "..", "unknown", "sim.log"] {
            assert!(sidecar_log_paths(&tmp.0, bad).is_err(), "应拒绝非法后端名: {bad:?}");
        }
    }

    #[test]
    fn read_sidecar_logs_bounds_budget_stitches_backup_and_preserves_utf8() {
        let tmp = TempTestDir::new("read");
        fs::write(tmp.0.join("sim.log.1"), "旧段日志行1\n").unwrap();
        fs::write(tmp.0.join("sim.log"), "当前日志行2\n").unwrap();
        fs::write(tmp.0.join("multids.log"), "x".repeat(500)).unwrap();

        // 预算足够时 sim 拼接 .log.1 + .log，总字节严格 <= max_bytes
        let payload = read_sidecar_logs_from_dir(&tmp.0, Some(120)).expect("read bounded");
        assert_eq!(payload.max_bytes, 120);
        assert!(payload.total_returned_bytes <= 120);

        let sim = payload.logs.iter().find(|e| e.which == "sim").unwrap();
        assert!(sim.content.contains("旧段日志行1"));
        assert!(sim.content.contains("当前日志行2"));
        assert!(!sim.truncated);

        let mds = payload.logs.iter().find(|e| e.which == "multids").unwrap();
        assert!(mds.truncated);
        assert_eq!(mds.total_bytes, 500);
        assert!(mds.returned_bytes < 500);

        let radio = payload.logs.iter().find(|e| e.which == "radio").unwrap();
        assert_eq!(radio.total_bytes, 0);
        assert!(radio.content.is_empty());
        assert!(!radio.truncated);

        // 极小预算（切断在中文字符中间）不 panic 且不超界
        let tiny = read_sidecar_logs_from_dir(&tmp.0, Some(10)).expect("read tiny");
        assert!(tiny.total_returned_bytes <= 10);

        // 0 预算返回空且标记 truncated
        let zero = read_sidecar_logs_from_dir(&tmp.0, Some(0)).expect("read zero");
        assert_eq!(zero.total_returned_bytes, 0);
        assert!(zero.logs.iter().find(|e| e.which == "sim").unwrap().truncated);

        // 超大 max_bytes 自动钳制到硬上限
        let clamped = read_sidecar_logs_from_dir(&tmp.0, Some(usize::MAX)).expect("read clamped");
        assert_eq!(clamped.max_bytes, SIDECAR_LOG_READ_HARD_MAX_BYTES);
    }

    #[test]
    fn sanitize_log_text_redacts_secrets_and_personal_paths_while_keeping_frc_paths() {
        let fake_mac_path = concat!("/", "Users", "/operator1/SecretShow/config.json");
        let fake_linux_path = concat!("/", "home", "/devuser/keys/cert.txt");
        let fake_win_path = concat!("C:\\", "Users", "\\operator2\\Desktop\\a.txt");
        let frc_rio_path = "/home/lvuser/roboatc/show.json";
        let fake_pem = format!(
            "{}RSA PRIVATE KEY{}\nMIIEowIBAAKCAQEAtest\n{}RSA PRIVATE KEY{}",
            concat!("---", "--BEGIN "),
            concat!("---", "--"),
            concat!("---", "--END "),
            concat!("---", "--")
        );
        let sample = format!(
            "connect 10.88.10.2:5810 ws://127.0.0.1:5899\n\
             mac={fake_mac_path}\n\
             linux={fake_linux_path}\n\
             win={fake_win_path}\n\
             rio={frc_rio_path}\n\
             openai=sk-proj-AbCdEf1234567890xyz\n\
             storage=roboatc.ai.key\n\
             gh=ghp_1234567890abcdef123456\n\
             Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload\n\
             token=\"my-secret-value-42\" password=hunter2\n\
             contact=pilot.test@example.org\n\
             {fake_pem}\n"
        );

        let cleaned = sanitize_log_text(&sample);
        assert!(cleaned.contains("10.88.10.2:5810"));
        assert!(cleaned.contains("127.0.0.1:5899"));
        assert!(cleaned.contains(frc_rio_path), "必须保留 FRC roboRIO 路径");

        assert!(!cleaned.contains("operator1"));
        assert!(!cleaned.contains("devuser"));
        assert!(!cleaned.contains("operator2"));
        assert!(!cleaned.contains("sk-proj-"));
        assert!(!cleaned.contains("roboatc.ai.key"));
        assert!(!cleaned.contains("ghp_1234567890"));
        assert!(!cleaned.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!cleaned.contains("my-secret-value-42"));
        assert!(!cleaned.contains("hunter2"));
        assert!(!cleaned.contains("pilot.test@example.org"));
        assert!(!cleaned.contains("MIIEowIBAAKCAQEAtest"));

        assert!(cleaned.contains("[REDACTED_KEY]"));
        assert!(cleaned.contains("[REDACTED_KEY_REF]"));
        assert!(cleaned.contains("[REDACTED_TOKEN]"));
        assert!(cleaned.contains("[REDACTED_EMAIL]"));
        assert!(cleaned.contains("[REDACTED_PRIVATE_KEY]"));
    }

    #[test]
    fn sanitize_log_text_redacts_compound_roboatc_secret_keys_and_preserves_counts() {
        let sample = concat!(
            "env ROBOATC_LAN_TOKEN=lan-secret-9988 MULTI_DS_LAN_TOKEN=\"ds-tok-7766\"\n",
            "OPENAI_API_KEY=oa-live-key-1122 ANTHROPIC_API_KEY=ant-live-key-3344\n",
            "{\"pairingToken\":\"pair-xyz-5566\",\"wpaPassphrase\":\"wifi-pass-8899\",",
            "\"passphrase\":\"radio-pass-0011\",\"tokenCount\":42,\"maxTokens\":1024}\n"
        );
        let cleaned = sanitize_log_text(sample);
        for leaked in [
            "lan-secret-9988",
            "ds-tok-7766",
            "oa-live-key-1122",
            "ant-live-key-3344",
            "pair-xyz-5566",
            "wifi-pass-8899",
            "radio-pass-0011",
        ] {
            assert!(
                !cleaned.contains(leaked),
                "复合敏感键的值不应泄漏: {leaked}; cleaned={cleaned}"
            );
        }
        assert!(cleaned.contains("ROBOATC_LAN_TOKEN=[REDACTED]"));
        assert!(cleaned.contains("MULTI_DS_LAN_TOKEN=\"[REDACTED]\""));
        assert!(cleaned.contains("OPENAI_API_KEY=[REDACTED]"));
        assert!(cleaned.contains("ANTHROPIC_API_KEY=[REDACTED]"));
        assert!(cleaned.contains("\"pairingToken\":\"[REDACTED]\""));
        assert!(cleaned.contains("\"wpaPassphrase\":\"[REDACTED]\""));
        assert!(cleaned.contains("\"passphrase\":\"[REDACTED]\""));
        // 非敏感计数/配置字段保持原样
        assert!(cleaned.contains("\"tokenCount\":42"));
        assert!(cleaned.contains("\"maxTokens\":1024"));
    }

    #[test]
    fn budget_allocator_and_utf8_helpers_edge_cases() {
        assert_eq!(allocate_log_budgets(&[5000, 100_000, 0], 64_000), vec![5000, 59_000, 0]);
        assert_eq!(allocate_log_budgets(&[100, 100, 100], 10), vec![3, 3, 4]);
        assert_eq!(allocate_log_budgets(&[100], 0), vec![0]);

        // 多字节中文字符从中间切开时不出现乱码前缀
        let raw = "你好世界".as_bytes();
        let decoded = decode_tail_utf8_lossy(&raw[1..]);
        assert_eq!(decoded, "好世界");

        let (trunc, was_trunc) = truncate_tail_utf8("你好世界", 6);
        assert_eq!(trunc, "世界");
        assert!(was_trunc);
    }

    #[test]
    fn tauri_conf_enforces_https_updater_transport() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        let updater = &conf["plugins"]["updater"];
        assert!(
            updater.get("dangerousInsecureTransportProtocol").is_none(),
            "生产配置不应保留 dangerousInsecureTransportProtocol"
        );
        let endpoints = updater["endpoints"].as_array().expect("updater endpoints array");
        assert!(!endpoints.is_empty());
        for ep in endpoints {
            let s = ep.as_str().expect("endpoint string");
            assert!(s.starts_with("https://"), "updater 端点必须使用 https: {s}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_in_log_dir_is_rejected() {
        use std::os::unix::fs::symlink;
        let tmp = TempTestDir::new("symlink");
        let outside = TempTestDir::new("outside");
        let secret_file = outside.0.join("outside.txt");
        fs::write(&secret_file, "top-secret-content").unwrap();
        symlink(&secret_file, tmp.0.join("sim.log")).unwrap();

        assert!(
            read_sidecar_logs_from_dir(&tmp.0, Some(1024)).is_err(),
            "读取阶段必须拒绝日志目录内符号链接逃逸"
        );
        assert!(
            RotatingLogWriter::open(&tmp.0, "sim", 1024).is_err(),
            "写入阶段必须拒绝向符号链接目标写入"
        );

        // 日志目录本身是符号链接时同样拒绝（防共享 /tmp 预建符号链接）
        let parent = TempTestDir::new("symlink-dir-parent");
        let linked_log_dir = parent.0.join("roboatc-link");
        symlink(&outside.0, &linked_log_dir).unwrap();
        assert!(
            read_sidecar_logs_from_dir(&linked_log_dir, Some(1024)).is_err(),
            "读取阶段必须拒绝符号链接日志目录"
        );
        assert!(
            RotatingLogWriter::open(&linked_log_dir, "sim", 1024).is_err(),
            "写入阶段必须拒绝符号链接日志目录"
        );
    }
}
