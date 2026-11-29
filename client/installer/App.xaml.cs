using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Windows;

namespace HoloSetup
{
    public enum Mode { Install, Uninstall, Corrupt }

    public partial class App : Application
    {
        protected override void OnStartup(StartupEventArgs e)
        {
            base.OnStartup(e);
            var args = e.Args;
            var exe = Process.GetCurrentProcess().MainModule.FileName;
            DispatcherUnhandledException += (s, ex) =>
            {
                Log.Write("unhandled: " + ex.Exception);
                MessageBox.Show("Что-то пошло не так: " + ex.Exception.Message + "\n\nПодробности: " + Log.FilePath, "Установка Holo", MessageBoxButton.OK, MessageBoxImage.Error);
                ex.Handled = true;
                Shutdown(1);
            };
            try
            {
                Log.Write("start: " + exe + " " + string.Join(" ", args));

                // ---------------- служебные режимы (проверка установщика без настоящей установки)
                int i = Array.IndexOf(args, "--snapshot");
                if (i >= 0)
                {
                    var m0 = Manifest.Read(exe, out _) ?? new Manifest { Version = "5.0.8", Unpacked = 290L << 20 };
                    HoloSetup.MainWindow.RenderSnapshots(m0, exe, args[i + 1]);
                    Shutdown(0);
                    return;
                }
                i = Array.IndexOf(args, "--verify");
                if (i >= 0)
                {
                    var mv = Manifest.Read(exe, out var why);
                    bool ok = mv != null && mv.Verify(exe, null);
                    File.WriteAllText(args[i + 1], ok ? "OK " + mv.Version : "CORRUPT " + (why ?? "контрольная сумма не совпала"), Encoding.UTF8);
                    Shutdown(ok ? 0 : 2);
                    return;
                }
                i = Array.IndexOf(args, "--sandbox-install");
                if (i >= 0)
                {
                    RunHeadless(args[i + 2], () =>
                    {
                        var ms = Manifest.Read(exe, out var why) ?? throw new Exception("нет архива: " + why);
                        var root = args[i + 1];
                        Setup.Install(ms, exe, Path.Combine(root, "app"), true, Profile.Sandbox(root), null);
                    });
                    return;
                }
                i = Array.IndexOf(args, "--sandbox-uninstall");
                if (i >= 0)
                {
                    RunHeadless(args[i + 2], () =>
                    {
                        var root = args[i + 1];
                        Setup.Uninstall(Path.Combine(root, "app"), true, Profile.Sandbox(root), null, null);
                    });
                    return;
                }

                // ---------------- обычный запуск
                var manifest = Manifest.Read(exe, out var problem);
                bool uninstallArgs = args.Any(a => a.Equals("/currentuser", StringComparison.OrdinalIgnoreCase)
                                                || a.Equals("/uninstall", StringComparison.OrdinalIgnoreCase)
                                                || a.Equals("/S", StringComparison.Ordinal)
                                                || a.StartsWith("_?=", StringComparison.Ordinal));
                bool namedUninstaller = Path.GetFileName(exe).IndexOf("uninstall", StringComparison.OrdinalIgnoreCase) >= 0;

                if (manifest == null && (uninstallArgs || namedUninstaller))
                {
                    if (args.Contains("/S"))
                    {
                        Shutdown(SilentUninstall(args, exe));
                        return;
                    }
                    Show(new MainWindow(Mode.Uninstall, null, exe, Profile.Real(), null));
                    return;
                }
                if (manifest == null)
                {
                    long size = 0;
                    try { size = new FileInfo(exe).Length; } catch { }
                    Show(new MainWindow(Mode.Corrupt, null, exe, Profile.Real(), problem + $" (размер файла {size / 1048576.0:0.0} МБ)"));
                    return;
                }
                Show(new MainWindow(Mode.Install, manifest, exe, Profile.Real(), null));
            }
            catch (Exception ex)
            {
                Log.Write("startup: " + ex);
                MessageBox.Show("Не удалось запустить установку: " + ex.Message, "Установка Holo", MessageBoxButton.OK, MessageBoxImage.Error);
                Shutdown(1);
            }
        }

        void Show(Window w)
        {
            MainWindow = w;
            w.Show();
        }

        void RunHeadless(string resultFile, Action action)
        {
            try
            {
                action();
                File.WriteAllText(resultFile, "OK", Encoding.UTF8);
                Shutdown(0);
            }
            catch (Exception ex)
            {
                File.WriteAllText(resultFile, "FAIL " + ex.Message + (ex is SetupException se && se.Detail != null ? " — " + se.Detail : "") + "\n" + ex, Encoding.UTF8);
                Shutdown(1);
            }
        }

        /// <summary>
        /// Тихое удаление (/S) — так старый деинсталлятор вызывает установщик electron-builder при обновлении:
        /// «/S /KEEP_APP_DATA … _?=папка». Удаляем файлы приложения и выходим с кодом 0; данные пользователя не трогаем.
        /// </summary>
        static int SilentUninstall(string[] args, string exe)
        {
            try
            {
                var inPlace = args.FirstOrDefault(a => a.StartsWith("_?=", StringComparison.Ordinal));
                var dir = inPlace != null ? inPlace.Substring(3) : Path.GetDirectoryName(exe);
                Setup.Uninstall(dir, false, Profile.Real(), exe, null);
                if (inPlace == null) Setup.ScheduleSelfDelete(exe, dir);
                return 0;
            }
            catch (Exception ex)
            {
                Log.Write("silent uninstall: " + ex);
                return 1;
            }
        }
    }
}
