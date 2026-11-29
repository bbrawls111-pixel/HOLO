using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Threading;
using Microsoft.Win32;

namespace HoloSetup
{
    /// <summary>Куда пишем ярлыки и реестр. Для проверок — «песочница», которая не трогает настоящую установку.</summary>
    public sealed class Profile
    {
        // Тот же ключ, что у прежнего установщика electron-builder (выводится из appId) — поэтому установка
        // встаёт поверх старой, в «Программах» не появляется второй Holo, а сборки electron-builder
        // по-прежнему могут ставиться поверх этой.
        public string AppGuid = "fab384b3-8bf2-5cf6-9fba-88f2012bb609";
        public string AppUserModelId = "app.holo.workspace";
        public string UninstallRoot = @"Software\Microsoft\Windows\CurrentVersion\Uninstall";
        public string AppKeyRoot = "Software";
        public string ShortcutName = "Holo.lnk";
        public string StartMenuDir = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
        public string DesktopDir = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        public string UserDataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Holo");
        public bool ManageProcesses = true;

        public static Profile Real() => new Profile();

        public static Profile Sandbox(string root) => new Profile
        {
            AppGuid = "HoloSetupSandbox",
            UninstallRoot = @"Software\HoloSetupSandbox\Uninstall",
            AppKeyRoot = @"Software\HoloSetupSandbox",
            ShortcutName = "HoloSandbox.lnk",
            StartMenuDir = Path.Combine(root, "startmenu"),
            DesktopDir = Path.Combine(root, "desktop"),
            UserDataDir = Path.Combine(root, "userdata"),
            ManageProcesses = false,
        };
    }

    public sealed class SetupProgress
    {
        public int Step;          // 0 — проверка, 1 — распаковка, 2 — ярлыки и регистрация
        public double Fraction;   // 0..1 всей установки
        public string Status = "";
    }

    public sealed class SetupException : Exception
    {
        public string Detail;
        public SetupException(string message, string detail = null) : base(message) { Detail = detail; }
    }

    public static class Setup
    {
        public const string UninstallerName = "Uninstall Holo.exe";

        // ---------------------------------------------------------------- где Holo
        public static string DefaultDir(Profile pf)
        {
            try
            {
                using (var k = Registry.CurrentUser.OpenSubKey(pf.AppKeyRoot + "\\" + pf.AppGuid))
                {
                    var loc = k?.GetValue("InstallLocation") as string;
                    if (!string.IsNullOrWhiteSpace(loc)) return Norm(loc);
                }
                using (var k = Registry.CurrentUser.OpenSubKey(pf.UninstallRoot + "\\" + pf.AppGuid))
                {
                    var loc = k?.GetValue("InstallLocation") as string;
                    if (!string.IsNullOrWhiteSpace(loc)) return Norm(loc);
                    var un = k?.GetValue("UninstallString") as string;
                    var dir = DirFromCommand(un);
                    if (dir != null) return dir;
                }
            }
            catch (Exception ex)
            {
                Log.Write("DefaultDir: " + ex.Message);
            }
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "Holo");
        }

        /// <summary>Установленная версия (null — Holo не установлен).</summary>
        public static string InstalledVersion(Profile pf, string dir)
        {
            try
            {
                using (var k = Registry.CurrentUser.OpenSubKey(pf.UninstallRoot + "\\" + pf.AppGuid))
                {
                    var v = k?.GetValue("DisplayVersion") as string;
                    if (!string.IsNullOrWhiteSpace(v) && IsHoloDir(dir)) return ShortVersion(v);
                }
                var exe = Path.Combine(dir, "Holo.exe");
                if (File.Exists(exe)) return ShortVersion(FileVersionInfo.GetVersionInfo(exe).ProductVersion);
            }
            catch
            {
                /* не знаем — значит, как новая установка */
            }
            return null;
        }

        /// <summary>«5.0.6.0» → «5.0.6»: Windows дописывает к версии файла четвёртое число.</summary>
        static string ShortVersion(string v)
        {
            if (string.IsNullOrWhiteSpace(v)) return null;
            v = v.Trim();
            var parts = v.Split('.');
            return parts.Length == 4 && parts[3] == "0" ? string.Join(".", parts, 0, 3) : v;
        }

        public static bool IsHoloDir(string dir) =>
            !string.IsNullOrEmpty(dir) && File.Exists(Path.Combine(dir, "Holo.exe")) && Directory.Exists(Path.Combine(dir, "resources"));

        /// <summary>Выбранная пользователем папка → куда ставить: в чужую непустую папку — в подпапку Holo.</summary>
        public static string ResolveTarget(string picked)
        {
            picked = Norm(picked);
            if (IsHoloDir(picked)) return picked;
            if (Directory.Exists(picked) && Directory.EnumerateFileSystemEntries(picked).Any())
                return Path.Combine(picked, "Holo");
            return picked;
        }

        static string Norm(string p) => Path.GetFullPath(p.Trim().Trim('"')).TrimEnd('\\');

        static string DirFromCommand(string cmd)
        {
            if (string.IsNullOrWhiteSpace(cmd)) return null;
            cmd = cmd.Trim();
            string exe = cmd.StartsWith("\"") ? cmd.Substring(1, Math.Max(0, cmd.IndexOf('"', 1) - 1)) : cmd.Split(' ')[0];
            try
            {
                return string.IsNullOrEmpty(exe) ? null : Path.GetDirectoryName(exe);
            }
            catch
            {
                return null;
            }
        }

        // ---------------------------------------------------------------- запущенный Holo
        public static List<Process> Running(string dir)
        {
            var list = new List<Process>();
            var prefix = Norm(dir) + "\\";
            foreach (var p in Process.GetProcessesByName("Holo"))
            {
                try
                {
                    var f = p.MainModule?.FileName;
                    if (f != null && f.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                    {
                        list.Add(p);
                        continue;
                    }
                }
                catch
                {
                    /* чужой процесс без доступа */
                }
                p.Dispose();
            }
            return list;
        }

        /// <summary>Закрыть Holo из этой папки: сначала вежливо (окно), потом принудительно.</summary>
        public static void CloseRunning(string dir)
        {
            var procs = Running(dir);
            if (procs.Count == 0) return;
            foreach (var p in procs)
            {
                try { p.CloseMainWindow(); } catch { }
            }
            var until = DateTime.Now.AddSeconds(5);
            while (DateTime.Now < until && procs.Any(p => { try { return !p.HasExited; } catch { return false; } }))
                Thread.Sleep(150);
            foreach (var p in procs)
            {
                try
                {
                    if (!p.HasExited)
                    {
                        p.Kill();
                        p.WaitForExit(3000);
                    }
                }
                catch { }
                p.Dispose();
            }
            Thread.Sleep(300); // Windows отпускает файлы не мгновенно
        }

        // ---------------------------------------------------------------- установка
        public static void Install(Manifest m, string exe, string dir, bool desktop, Profile pf, Action<SetupProgress> report)
        {
            dir = Norm(dir);
            Log.Write($"install {m.Version} → {dir}");
            void Report(int step, double frac, string status) => report?.Invoke(new SetupProgress { Step = step, Fraction = frac, Status = status });

            // 1. Целостность: битый файл не ставим.
            Report(0, 0, "Проверяем установщик…");
            if (!m.Verify(exe, f => Report(0, 0.08 * f, "Проверяем установщик…")))
                throw new SetupException("Установщик повреждён", "Контрольная сумма архива не совпала: файл испорчен при скачивании или копировании. Скачайте установщик ещё раз.");

            // 2. Распаковка во временную папку рядом — старая версия остаётся целой, пока новая не готова.
            var stage = dir + ".holo-new";
            DeleteDir(stage);
            Directory.CreateDirectory(stage);
            var stageFull = Path.GetFullPath(stage) + "\\";
            using (var payload = m.OpenPayload(exe))
            using (var zip = new ZipArchive(payload, ZipArchiveMode.Read))
            {
                long total = Math.Max(1, zip.Entries.Sum(e => e.Length));
                long done = 0;
                int files = 0, count = zip.Entries.Count(e => !string.IsNullOrEmpty(e.Name));
                var buf = new byte[1 << 20];
                foreach (var e in zip.Entries)
                {
                    var rel = e.FullName.Replace('/', '\\');
                    var target = Path.GetFullPath(Path.Combine(stage, rel));
                    if (!target.StartsWith(stageFull, StringComparison.OrdinalIgnoreCase))
                        throw new SetupException("Установщик повреждён", "В архиве недопустимый путь: " + e.FullName);
                    if (string.IsNullOrEmpty(e.Name))
                    {
                        Directory.CreateDirectory(target);
                        continue;
                    }
                    Directory.CreateDirectory(Path.GetDirectoryName(target));
                    using (var src = e.Open())
                    using (var dst = new FileStream(target, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 16))
                    {
                        int n;
                        while ((n = src.Read(buf, 0, buf.Length)) > 0)
                        {
                            dst.Write(buf, 0, n);
                            done += n;
                        }
                    }
                    try { File.SetLastWriteTime(target, e.LastWriteTime.DateTime); } catch { }
                    files++;
                    if (files % 8 == 0 || files == count)
                        Report(1, 0.08 + 0.84 * done / total, $"Распаковываем файлы · {files} из {count}");
                }
            }

            // 3. Подмена: старая папка → .holo-old, новая → на её место; при сбое — откат.
            Report(2, 0.93, "Заменяем файлы…");
            if (Directory.Exists(dir))
            {
                if (!IsHoloDir(dir) && Directory.EnumerateFileSystemEntries(dir).Any())
                    throw new SetupException("Папка занята", "В папке «" + dir + "» уже есть другие файлы. Выберите пустую папку.");
                var old = dir + ".holo-old";
                DeleteDir(old);
                Retry(() => Directory.Move(dir, old), "Не удалось заменить файлы Holo — возможно, Holo ещё открыт. Закройте его и нажмите «Повторить».");
                try
                {
                    Retry(() => Directory.Move(stage, dir), "Не удалось переместить новые файлы.");
                }
                catch
                {
                    try { Directory.Move(old, dir); } catch { }
                    throw;
                }
                try { DeleteDir(old); } catch (Exception ex) { Log.Write("old dir left: " + ex.Message); }
            }
            else
            {
                Directory.CreateDirectory(Path.GetDirectoryName(dir));
                Retry(() => Directory.Move(stage, dir), "Не удалось переместить новые файлы.");
            }

            // 4. Деинсталлятор — эта же заготовка без архива.
            Report(2, 0.95, "Создаём ярлыки…");
            using (var src = new FileStream(exe, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var dst = new FileStream(Path.Combine(dir, UninstallerName), FileMode.Create, FileAccess.Write))
            {
                var buf = new byte[1 << 16];
                long left = m.Offset;
                while (left > 0)
                {
                    int n = src.Read(buf, 0, (int)Math.Min(buf.Length, left));
                    if (n <= 0) break;
                    dst.Write(buf, 0, n);
                    left -= n;
                }
            }

            // 5. Ярлыки (с AppUserModelID — иначе Windows не покажет уведомления Holo).
            var appExe = Path.Combine(dir, m.Exe);
            Native.CreateShortcut(Path.Combine(pf.StartMenuDir, pf.ShortcutName), appExe, "Holo", pf.AppUserModelId);
            var desktopLnk = Path.Combine(pf.DesktopDir, pf.ShortcutName);
            if (desktop) Native.CreateShortcut(desktopLnk, appExe, "Holo", pf.AppUserModelId);
            else if (File.Exists(desktopLnk) && PointsInto(desktopLnk, dir)) File.Delete(desktopLnk);

            // 6. Регистрация в «Программах и компонентах».
            Report(2, 0.98, "Регистрируем в Windows…");
            Register(m, dir, pf);
            Report(2, 1, "Готово");
            Log.Write("install done");
        }

        static void Register(Manifest m, string dir, Profile pf)
        {
            using (var k = Registry.CurrentUser.CreateSubKey(pf.AppKeyRoot + "\\" + pf.AppGuid))
                k.SetValue("InstallLocation", dir);
            var un = Path.Combine(dir, UninstallerName);
            using (var u = Registry.CurrentUser.CreateSubKey(pf.UninstallRoot + "\\" + pf.AppGuid))
            {
                u.SetValue("DisplayName", "Holo");
                u.SetValue("DisplayVersion", m.Version);
                u.SetValue("Publisher", "Holo");
                u.SetValue("DisplayIcon", Path.Combine(dir, m.Exe) + ",0");
                u.SetValue("InstallLocation", dir);
                u.SetValue("UninstallString", "\"" + un + "\" /currentuser");
                u.SetValue("QuietUninstallString", "\"" + un + "\" /currentuser /S");
                u.SetValue("EstimatedSize", (int)Math.Min(int.MaxValue, m.Unpacked / 1024), RegistryValueKind.DWord);
                u.SetValue("NoModify", 1, RegistryValueKind.DWord);
                u.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                u.SetValue("InstallDate", DateTime.Now.ToString("yyyyMMdd"));
            }
        }

        // ---------------------------------------------------------------- удаление
        /// <summary>
        /// Удалить Holo из dir. Удаляем только если там действительно Holo: деинсталлятор, скопированный
        /// куда-нибудь на рабочий стол, не должен снести чужие файлы.
        /// </summary>
        public static void Uninstall(string dir, bool removeData, Profile pf, string selfPath, Action<SetupProgress> report)
        {
            dir = Norm(dir);
            Log.Write("uninstall " + dir);
            void Report(double frac, string status) => report?.Invoke(new SetupProgress { Step = 1, Fraction = frac, Status = status });
            if (!IsHoloDir(dir))
                throw new SetupException("Holo не найден", "В папке «" + dir + "» нет Holo — удалять нечего.");

            if (pf.ManageProcesses)
            {
                Report(0.05, "Закрываем Holo…");
                CloseRunning(dir);
            }

            Report(0.15, "Удаляем ярлыки…");
            foreach (var lnk in new[] { Path.Combine(pf.StartMenuDir, pf.ShortcutName), Path.Combine(pf.DesktopDir, pf.ShortcutName) })
            {
                try { if (File.Exists(lnk) && PointsInto(lnk, dir)) File.Delete(lnk); } catch { }
            }

            Report(0.25, "Убираем из списка программ…");
            try { Registry.CurrentUser.DeleteSubKeyTree(pf.UninstallRoot + "\\" + pf.AppGuid, false); } catch { }
            try { Registry.CurrentUser.DeleteSubKeyTree(pf.AppKeyRoot + "\\" + pf.AppGuid, false); } catch { }

            Report(0.3, "Удаляем файлы…");
            var self = selfPath == null ? null : Path.GetFullPath(selfPath);
            var all = Directory.GetFiles(dir, "*", SearchOption.AllDirectories);
            int i = 0;
            foreach (var f in all)
            {
                i++;
                if (self != null && string.Equals(Path.GetFullPath(f), self, StringComparison.OrdinalIgnoreCase)) continue;
                try
                {
                    File.SetAttributes(f, FileAttributes.Normal);
                    File.Delete(f);
                }
                catch (Exception ex)
                {
                    Log.Write("delete failed: " + f + " — " + ex.Message);
                }
                if (i % 16 == 0) Report(0.3 + 0.6 * i / all.Length, "Удаляем файлы…");
            }
            foreach (var d in Directory.GetDirectories(dir, "*", SearchOption.AllDirectories).OrderByDescending(x => x.Length))
            {
                try { Directory.Delete(d, false); } catch { }
            }
            if (self == null)
            {
                try { Directory.Delete(dir, false); } catch { }
            }

            if (removeData && Directory.Exists(pf.UserDataDir))
            {
                Report(0.95, "Удаляем данные…");
                try { DeleteDir(pf.UserDataDir); } catch (Exception ex) { Log.Write("user data: " + ex.Message); }
            }
            Report(1, "Готово");
        }

        /// <summary>Деинсталлятор не может удалить сам себя, пока работает: это сделает cmd через пару секунд.</summary>
        public static void ScheduleSelfDelete(string selfPath, string dir)
        {
            var cmd = "/c ping 127.0.0.1 -n 3 > nul & del /f /q \"" + selfPath + "\" & rmdir \"" + dir + "\"";
            Process.Start(new ProcessStartInfo("cmd.exe", cmd) { CreateNoWindow = true, UseShellExecute = false, WindowStyle = ProcessWindowStyle.Hidden });
        }

        // ---------------------------------------------------------------- мелочи
        static bool PointsInto(string lnk, string dir)
        {
            var t = Native.ShortcutTarget(lnk);
            return string.IsNullOrEmpty(t) || t.StartsWith(Norm(dir) + "\\", StringComparison.OrdinalIgnoreCase);
        }

        public static void DeleteDir(string path)
        {
            if (!Directory.Exists(path)) return;
            for (int attempt = 0; ; attempt++)
            {
                try
                {
                    foreach (var f in Directory.GetFiles(path, "*", SearchOption.AllDirectories)) File.SetAttributes(f, FileAttributes.Normal);
                    Directory.Delete(path, true);
                    return;
                }
                catch when (attempt < 10)
                {
                    Thread.Sleep(250);
                }
            }
        }

        static void Retry(Action action, string message)
        {
            for (int attempt = 0; ; attempt++)
            {
                try
                {
                    action();
                    return;
                }
                catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
                {
                    if (attempt >= 20) throw new SetupException("Файлы заняты", message + " (" + ex.Message + ")");
                    Thread.Sleep(300);
                }
            }
        }
    }
}
