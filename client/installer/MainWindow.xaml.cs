using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using Path = System.IO.Path;

namespace HoloSetup
{
    public partial class MainWindow : Window
    {
        enum MsgKind { Error, Warn, Success }

        sealed class StepRow
        {
            public Ellipse Pending;
            public FrameworkElement Active, Done;
            public TextBlock Label;
        }

        static bool snapshotMode;

        readonly Mode mode;
        readonly Manifest m;
        readonly string exe;
        readonly Profile pf;
        string dir;
        string installed;
        bool busy;
        bool removed;
        Action msgPrimary, msgSecondary;
        readonly StepRow[] steps = new StepRow[3];
        AnimationClock orbitClock;

        public MainWindow(Mode mode, Manifest m, string exe, Profile pf, string corruptInfo)
        {
            InitializeComponent();
            this.mode = mode;
            this.m = m;
            this.exe = exe;
            this.pf = pf;
            Frame.SizeChanged += (s, e) => Frame.Clip = new RectangleGeometry(new Rect(e.NewSize), 22, 22);
            BuildFeatures();
            BuildSteps();
            Loaded += (s, e) => StartAmbient();
            KeyDown += OnKey;
            Closing += (s, e) => { if (busy) e.Cancel = true; };
            Closed += (s, e) =>
            {
                if (removed && !snapshotMode) Setup.ScheduleSelfDelete(exe, dir);
            };

            if (mode == Mode.Install) SetupInstall();
            else if (mode == Mode.Uninstall) SetupUninstall();
            else SetupCorrupt(corruptInfo);
        }

        // ================================================================ режимы
        void SetupInstall()
        {
            dir = Setup.DefaultDir(pf);
            ApplyInstallTexts();
            ShowPage(PageWelcome);
        }

        void ApplyInstallTexts()
        {
            installed = Setup.InstalledVersion(pf, dir);
            DirText.Text = dir;
            DirText.ToolTip = dir;
            SizeNote.Text = $"≈ {Math.Max(1, m.Unpacked / 1048576)} МБ на диске · без прав администратора";
            if (installed == null)
            {
                WelcomeEyebrow.Text = "УСТАНОВКА";
                WelcomeTitle.Text = "Всё готово к установке";
                WelcomeSub.Text = "Holo встанет в папку программ — это займёт меньше минуты.";
                InstallBtnText.Text = "Установить";
                VersionText.Text = "Версия " + m.Version;
                ProgressEyebrow.Text = "УСТАНОВКА";
                ProgressTitle.Text = "Устанавливаем Holo";
                DoneTitle.Text = "Holo установлен";
            }
            else if (installed == m.Version)
            {
                WelcomeEyebrow.Text = "ПЕРЕУСТАНОВКА";
                WelcomeTitle.Text = "Переустановка Holo " + m.Version;
                WelcomeSub.Text = "Эта версия уже стоит — файлы приложения заменятся свежими. Вход и настройки сохранятся.";
                InstallBtnText.Text = "Переустановить";
                VersionText.Text = "Версия " + m.Version;
                ProgressEyebrow.Text = "ПЕРЕУСТАНОВКА";
                ProgressTitle.Text = "Переустанавливаем Holo";
                DoneTitle.Text = "Holo переустановлен";
            }
            else
            {
                WelcomeEyebrow.Text = "ОБНОВЛЕНИЕ";
                WelcomeTitle.Text = "Обновление до " + m.Version;
                WelcomeSub.Text = "Сейчас установлена версия " + installed + ". Вход, настройки и файлы проекта сохранятся.";
                InstallBtnText.Text = "Обновить";
                VersionText.Text = installed + "  →  " + m.Version;
                ProgressEyebrow.Text = "ОБНОВЛЕНИЕ";
                ProgressTitle.Text = "Обновляем Holo";
                DoneTitle.Text = "Holo обновлён до " + m.Version;
            }
        }

        void SetupUninstall()
        {
            Title = "Удаление Holo";
            CaptionText.Text = "Удаление Holo";
            dir = Path.GetDirectoryName(exe);
            var ver = Setup.InstalledVersion(pf, dir);
            VersionText.Text = ver != null ? "Установлена версия " + ver : "Holo";
            if (!Setup.IsHoloDir(dir))
            {
                ShowMessage(MsgKind.Error, "Holo не найден", "Рядом с этим файлом нет Holo — удалять нечего. Удалите Holo через «Параметры → Приложения».",
                    null, "Закрыть", Close, null, null);
                return;
            }
            ShowPage(PageUninstall);
        }

        void SetupCorrupt(string info)
        {
            VersionText.Text = "Файл повреждён";
            VersionText.Foreground = Hex("#FFB4B4");
            VersionChip.Background = Hex("#26F87171");
            VersionChip.BorderBrush = Hex("#66F87171");
            ShowMessage(MsgKind.Error, "Установщик скачался не полностью",
                "Файл оборвался при скачивании или испортился при копировании, поэтому ставить его нельзя. Скачайте установщик ещё раз — Holo 5.0.8 и новее докачивает файлы с места обрыва.",
                info, "Закрыть", Close, null, null);
        }

        // ================================================================ установка
        async void StartInstall()
        {
            if (busy) return;
            if (pf.ManageProcesses && Setup.Running(dir).Any())
            {
                ShowRunning(false);
                return;
            }
            busy = true;
            CloseBtn.IsEnabled = false;
            Steps.Visibility = Visibility.Visible;
            SetProgress(new SetupProgress { Step = 0, Fraction = 0, Status = "Готовимся…" }, true);
            ShowPage(PageProgress);
            SpinFast(true);
            var target = dir;
            bool desktop = DesktopBox.IsChecked == true, launch = LaunchBox.IsChecked == true;
            var progress = new Progress<SetupProgress>(p => SetProgress(p, false));
            try
            {
                await Task.Run(() => Setup.Install(m, exe, target, desktop, pf, p => ((IProgress<SetupProgress>)progress).Report(p)));
                busy = false;
                CloseBtn.IsEnabled = true;
                SpinFast(false);
                ShowDone(desktop, launch);
            }
            catch (Exception ex)
            {
                busy = false;
                CloseBtn.IsEnabled = true;
                SpinFast(false);
                Log.Write("install failed: " + ex);
                var se = ex as SetupException;
                ShowMessage(MsgKind.Error, se?.Message ?? "Не удалось установить Holo", se?.Detail ?? ex.Message,
                    "Подробности — в журнале: " + Log.FilePath, "Повторить", StartInstall, "Закрыть", Close);
            }
        }

        void ShowDone(bool desktop, bool launch)
        {
            DoneSub.Text = desktop ? "Ярлык — на рабочем столе и в меню «Пуск»." : "Holo — в меню «Пуск».";
            LaunchBtn.IsEnabled = true;
            LaunchBtnText.Text = "Запустить Holo";
            ShowPage(PageDone);
            if (snapshotMode)
            {
                DoneCheck.StrokeDashOffset = 0;
                return;
            }
            DoneCheck.BeginAnimation(Shape.StrokeDashOffsetProperty,
                new DoubleAnimation(9, 0, TimeSpan.FromMilliseconds(520)) { BeginTime = TimeSpan.FromMilliseconds(160), EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut } });
            if (launch)
            {
                LaunchBtn.IsEnabled = false;
                LaunchBtnText.Text = "Запускаем Holo…";
                Delay(900, () =>
                {
                    Launch();
                    Delay(1400, Close);
                });
            }
        }

        void Launch()
        {
            try
            {
                Process.Start(new ProcessStartInfo(Path.Combine(dir, m.Exe)) { WorkingDirectory = dir, UseShellExecute = true });
            }
            catch (Exception ex)
            {
                Log.Write("launch: " + ex.Message);
            }
        }

        // ================================================================ удаление
        async void StartUninstall()
        {
            if (busy) return;
            if (pf.ManageProcesses && Setup.Running(dir).Any())
            {
                ShowRunning(true);
                return;
            }
            busy = true;
            CloseBtn.IsEnabled = false;
            ProgressEyebrow.Text = "УДАЛЕНИЕ";
            ProgressEyebrow.Foreground = new SolidColorBrush(Color.FromRgb(0xFF, 0x8A, 0x8A));
            ProgressTitle.Text = "Удаляем Holo";
            Steps.Visibility = Visibility.Collapsed;
            SetProgress(new SetupProgress { Step = 1, Fraction = 0, Status = "Готовимся…" }, true);
            ShowPage(PageProgress);
            SpinFast(true);
            bool removeData = RemoveDataBox.IsChecked == true;
            var progress = new Progress<SetupProgress>(p => SetProgress(p, false));
            try
            {
                await Task.Run(() => Setup.Uninstall(dir, removeData, pf, exe, p => ((IProgress<SetupProgress>)progress).Report(p)));
                removed = true;
                busy = false;
                CloseBtn.IsEnabled = true;
                SpinFast(false);
                ShowMessage(MsgKind.Success, "Holo удалён",
                    removeData ? "Приложение и данные на этом компьютере удалены." : "Приложение удалено. Вход и настройки остались — если установите Holo снова, всё будет на месте.",
                    null, "Готово", Close, null, null);
            }
            catch (Exception ex)
            {
                busy = false;
                CloseBtn.IsEnabled = true;
                SpinFast(false);
                Log.Write("uninstall failed: " + ex);
                var se = ex as SetupException;
                ShowMessage(MsgKind.Error, se?.Message ?? "Не удалось удалить Holo", se?.Detail ?? ex.Message,
                    "Подробности — в журнале: " + Log.FilePath, "Повторить", StartUninstall, "Закрыть", Close);
            }
        }

        void ShowRunning(bool uninstall)
        {
            ShowMessage(MsgKind.Warn, "Holo сейчас открыт",
                "Чтобы " + (uninstall ? "удалить" : "обновить") + " Holo, его нужно закрыть. Документы сохраняются сами — ничего не потеряется.",
                null, "Закрыть Holo и продолжить", async () =>
                {
                    MsgPrimary.IsEnabled = false;
                    MsgPrimaryText.Text = "Закрываем Holo…";
                    await Task.Run(() => Setup.CloseRunning(dir));
                    MsgPrimary.IsEnabled = true;
                    if (uninstall) StartUninstall();
                    else StartInstall();
                }, "Отмена", () => ShowPage(uninstall ? (FrameworkElement)PageUninstall : PageWelcome));
        }

        // ================================================================ прогресс
        void SetProgress(SetupProgress p, bool instant)
        {
            double f = Math.Max(0, Math.Min(1, p.Fraction));
            PercentText.Text = (int)Math.Round(f * 100) + "%";
            StatusText.Text = p.Status;
            for (int i = 0; i < steps.Length; i++) SetStep(i, i < p.Step ? 2 : i == p.Step ? (f >= 1 ? 2 : 1) : 0);
            double width = Math.Max(0, (BarTrack.ActualWidth > 0 ? BarTrack.ActualWidth : 318) * f);
            if (instant || snapshotMode)
            {
                BarFill.BeginAnimation(WidthProperty, null);
                BarFill.Width = width;
            }
            else
            {
                BarFill.BeginAnimation(WidthProperty, new DoubleAnimation(width, TimeSpan.FromMilliseconds(240)) { EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut } });
            }
        }

        void BuildSteps()
        {
            string[] labels = { "Проверка установщика", "Распаковка файлов", "Ярлыки и регистрация в Windows" };
            for (int i = 0; i < labels.Length; i++)
            {
                var row = new Grid { Margin = new Thickness(0, 0, 0, 12) };
                var icon = new Grid { Width = 22, Height = 22, HorizontalAlignment = HorizontalAlignment.Left };
                var pending = new Ellipse { Stroke = Hex("#3DFFFFFF"), StrokeThickness = 1.5 };
                var active = new Grid();
                active.Children.Add(new Ellipse { Stroke = Hex("#2EA18BFF"), StrokeThickness = 2 });
                var arc = new System.Windows.Shapes.Path
                {
                    Data = Geometry.Parse("M11,2 A9,9 0 0 1 20,11"),
                    Stroke = Hex("#C4B5FD"),
                    StrokeThickness = 2,
                    StrokeStartLineCap = PenLineCap.Round,
                    StrokeEndLineCap = PenLineCap.Round,
                    Width = 22,
                    Height = 22,
                    RenderTransformOrigin = new Point(0.5, 0.5),
                };
                var rot = new RotateTransform();
                arc.RenderTransform = rot;
                if (!snapshotMode) rot.BeginAnimation(RotateTransform.AngleProperty, new DoubleAnimation(0, 360, TimeSpan.FromSeconds(0.9)) { RepeatBehavior = RepeatBehavior.Forever });
                else rot.Angle = 40;
                active.Children.Add(arc);
                var done = new Grid();
                done.Children.Add(new Ellipse { Fill = (Brush)FindResource("SuccessGradient") });
                done.Children.Add(new System.Windows.Shapes.Path
                {
                    Data = Geometry.Parse("M6.5,11.5 L9.6,14.6 L15.6,8.2"),
                    Stroke = Brushes.White,
                    StrokeThickness = 2,
                    StrokeStartLineCap = PenLineCap.Round,
                    StrokeEndLineCap = PenLineCap.Round,
                    StrokeLineJoin = PenLineJoin.Round,
                });
                icon.Children.Add(pending);
                icon.Children.Add(active);
                icon.Children.Add(done);
                var label = new TextBlock { Text = labels[i], Margin = new Thickness(34, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center, FontSize = 13.5 };
                row.Children.Add(icon);
                row.Children.Add(label);
                Steps.Children.Add(row);
                steps[i] = new StepRow { Pending = pending, Active = active, Done = done, Label = label };
                SetStep(i, 0);
            }
        }

        void SetStep(int i, int state)
        {
            var s = steps[i];
            s.Pending.Visibility = state == 0 ? Visibility.Visible : Visibility.Collapsed;
            s.Active.Visibility = state == 1 ? Visibility.Visible : Visibility.Collapsed;
            s.Done.Visibility = state == 2 ? Visibility.Visible : Visibility.Collapsed;
            s.Label.Foreground = (Brush)FindResource(state == 0 ? "Text3Brush" : state == 1 ? "TextBrush" : "Text2Brush");
            s.Label.FontWeight = state == 1 ? FontWeights.SemiBold : FontWeights.Normal;
        }

        void BuildFeatures()
        {
            string[] items =
            {
                "Документы вдвоём в реальном времени",
                "Чат, звонки и демонстрация экрана",
                "ИИ, 3D-модели и общая библиотека",
            };
            foreach (var text in items)
            {
                var row = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 0, 0, 10) };
                var badge = new Border
                {
                    Width = 22,
                    Height = 22,
                    CornerRadius = new CornerRadius(7),
                    Background = Hex("#1F7C5CFF"),
                    BorderBrush = Hex("#3D9B82FF"),
                    BorderThickness = new Thickness(1),
                    Child = new System.Windows.Shapes.Path
                    {
                        Data = Geometry.Parse("M5,10 L8.5,13.5 L15,6.5"),
                        Stroke = Hex("#C4B5FD"),
                        StrokeThickness = 1.8,
                        StrokeStartLineCap = PenLineCap.Round,
                        StrokeEndLineCap = PenLineCap.Round,
                        StrokeLineJoin = PenLineJoin.Round,
                    },
                };
                row.Children.Add(badge);
                row.Children.Add(new TextBlock
                {
                    Text = text,
                    Margin = new Thickness(11, 0, 0, 0),
                    VerticalAlignment = VerticalAlignment.Center,
                    FontSize = 13,
                    MaxWidth = 290,
                    TextWrapping = TextWrapping.Wrap,
                    Foreground = (Brush)FindResource("Text2Brush"),
                });
                Features.Children.Add(row);
            }
        }

        // ================================================================ сообщения
        void ShowMessage(MsgKind kind, string title, string text, string detail, string primary, Action primaryAction, string secondary, Action secondaryAction)
        {
            string brushKey = kind == MsgKind.Error ? "DangerGradient" : kind == MsgKind.Warn ? "WarnGradient" : "SuccessGradient";
            MsgIcon.Fill = (Brush)FindResource(brushKey);
            var glow = kind == MsgKind.Error ? Color.FromRgb(0xF8, 0x71, 0x71) : kind == MsgKind.Warn ? Color.FromRgb(0xF5, 0x9E, 0x0B) : Color.FromRgb(0x45, 0xE3, 0xA0);
            MsgGlow.Fill = new RadialGradientBrush(Color.FromArgb(0x80, glow.R, glow.G, glow.B), Color.FromArgb(0, glow.R, glow.G, glow.B));
            MsgGlyph.Text = kind == MsgKind.Success ? "✓" : "!";
            MsgTitle.Text = title;
            MsgText.Text = text;
            MsgDetail.Text = detail ?? "";
            MsgDetail.Visibility = string.IsNullOrEmpty(detail) ? Visibility.Collapsed : Visibility.Visible;
            MsgPrimaryText.Text = primary;
            MsgPrimary.IsEnabled = true;
            msgPrimary = primaryAction;
            MsgSecondary.Content = secondary ?? "";
            MsgSecondary.Visibility = secondary == null ? Visibility.Collapsed : Visibility.Visible;
            msgSecondary = secondaryAction;
            ShowPage(PageMessage);
        }

        // ================================================================ анимации
        void ShowPage(FrameworkElement page)
        {
            foreach (FrameworkElement p in Pages.Children) p.Visibility = p == page ? Visibility.Visible : Visibility.Collapsed;
            if (snapshotMode || !IsLoaded)
            {
                page.Opacity = 1;
                page.RenderTransform = null;
                return;
            }
            var tt = new TranslateTransform(0, 14);
            page.RenderTransform = tt;
            var ease = new CubicEase { EasingMode = EasingMode.EaseOut };
            page.BeginAnimation(OpacityProperty, new DoubleAnimation(0, 1, TimeSpan.FromMilliseconds(260)) { EasingFunction = ease });
            tt.BeginAnimation(TranslateTransform.YProperty, new DoubleAnimation(14, 0, TimeSpan.FromMilliseconds(340)) { EasingFunction = ease });
        }

        void StartAmbient()
        {
            if (snapshotMode) return;
            Drift(GlowAMove, TranslateTransform.XProperty, 0, 46, 9);
            Drift(GlowAMove, TranslateTransform.YProperty, 0, 34, 11);
            Drift(GlowBMove, TranslateTransform.XProperty, 0, -56, 10);
            Drift(GlowBMove, TranslateTransform.YProperty, 0, -32, 12.5);
            Drift(LogoFloat, TranslateTransform.YProperty, -6, 6, 3.2);
            Halo.BeginAnimation(OpacityProperty, new DoubleAnimation(0.55, 0.95, TimeSpan.FromSeconds(2.8))
            { AutoReverse = true, RepeatBehavior = RepeatBehavior.Forever, EasingFunction = new SineEase { EasingMode = EasingMode.EaseInOut } });
            var orbit = new DoubleAnimation(0, 360, TimeSpan.FromSeconds(18)) { RepeatBehavior = RepeatBehavior.Forever };
            orbitClock = orbit.CreateClock();
            OrbitRotate.ApplyAnimationClock(RotateTransform.AngleProperty, orbitClock);
            ShineMove.BeginAnimation(TranslateTransform.XProperty, new DoubleAnimation(-90, 420, TimeSpan.FromSeconds(1.6)) { RepeatBehavior = RepeatBehavior.Forever });
        }

        void SpinFast(bool fast)
        {
            if (orbitClock?.Controller != null) orbitClock.Controller.SpeedRatio = fast ? 7 : 1;
        }

        static void Drift(Animatable target, DependencyProperty prop, double from, double to, double seconds) =>
            target.BeginAnimation(prop, new DoubleAnimation(from, to, TimeSpan.FromSeconds(seconds))
            { AutoReverse = true, RepeatBehavior = RepeatBehavior.Forever, EasingFunction = new SineEase { EasingMode = EasingMode.EaseInOut } });

        static void Delay(int ms, Action action)
        {
            var t = new System.Windows.Threading.DispatcherTimer { Interval = TimeSpan.FromMilliseconds(ms) };
            t.Tick += (s, e) =>
            {
                t.Stop();
                action();
            };
            t.Start();
        }

        static SolidColorBrush Hex(string hex) => (SolidColorBrush)new BrushConverter().ConvertFromString(hex);

        // ================================================================ обработчики
        void Frame_MouseDown(object sender, MouseButtonEventArgs e)
        {
            if (e.ButtonState == MouseButtonState.Pressed)
            {
                try { DragMove(); } catch { }
            }
        }

        void OnKey(object sender, KeyEventArgs e)
        {
            if (e.Key == Key.Escape && !busy) Close();
        }

        void Min_Click(object sender, RoutedEventArgs e) => WindowState = WindowState.Minimized;

        void Close_Click(object sender, RoutedEventArgs e)
        {
            if (!busy) Close();
        }

        void Install_Click(object sender, RoutedEventArgs e) => StartInstall();

        void Uninstall_Click(object sender, RoutedEventArgs e) => StartUninstall();

        void Launch_Click(object sender, RoutedEventArgs e)
        {
            Launch();
            Close();
        }

        void ChangeDir_Click(object sender, RoutedEventArgs e)
        {
            var picked = Native.PickFolder(new WindowInteropHelper(this).Handle, dir, "Куда установить Holo");
            if (string.IsNullOrEmpty(picked)) return;
            dir = Setup.ResolveTarget(picked);
            ApplyInstallTexts();
        }

        void MsgPrimary_Click(object sender, RoutedEventArgs e) => msgPrimary?.Invoke();

        void MsgSecondary_Click(object sender, RoutedEventArgs e) => msgSecondary?.Invoke();

        // ================================================================ снимки экранов (проверка дизайна)
        public static void RenderSnapshots(Manifest m, string exe, string outDir)
        {
            snapshotMode = true;
            Application.Current.ShutdownMode = ShutdownMode.OnExplicitShutdown; // окна снимков закрываются по очереди
            Directory.CreateDirectory(outDir);
            var pf = Profile.Sandbox(Path.Combine(Path.GetTempPath(), "holo-setup-snap"));

            MainWindow Open(Mode mode, string info = null)
            {
                var w = new MainWindow(mode, m, exe, pf, info) { Left = -12000, Top = -12000, ShowActivated = false, ShowInTaskbar = false };
                w.Show();
                return w;
            }

            var a = Open(Mode.Install);
            a.Shot(outDir, "1-welcome");
            a.installed = "5.0.6";
            a.WelcomeEyebrow.Text = "ОБНОВЛЕНИЕ";
            a.WelcomeTitle.Text = "Обновление до " + m.Version;
            a.WelcomeSub.Text = "Сейчас установлена версия 5.0.6. Вход, настройки и файлы проекта сохранятся.";
            a.InstallBtnText.Text = "Обновить";
            a.VersionText.Text = "5.0.6  →  " + m.Version;
            a.Shot(outDir, "2-upgrade");
            a.ShowPage(a.PageProgress);
            a.SetProgress(new SetupProgress { Step = 1, Fraction = 0.64, Status = "Распаковываем файлы · 812 из 1 204" }, true);
            a.Shot(outDir, "3-progress");
            a.ShowDone(true, false);
            a.Shot(outDir, "4-done");
            a.ShowRunning(false);
            a.Shot(outDir, "5-running");
            a.ShowMessage(MsgKind.Error, "Файлы заняты", "Не удалось заменить файлы Holo — возможно, Holo ещё открыт. Закройте его и нажмите «Повторить».",
                "Подробности — в журнале: " + Log.FilePath, "Повторить", null, "Закрыть", null);
            a.Shot(outDir, "6-error");
            a.Close();

            var c = Open(Mode.Corrupt, "нет служебной метки в конце файла — он скачан не полностью (54,2 МБ)");
            c.Shot(outDir, "7-corrupt");
            c.Close();

            var u = Open(Mode.Uninstall);
            u.VersionText.Text = "Установлена версия " + m.Version;
            u.ShowPage(u.PageUninstall);
            u.Shot(outDir, "8-uninstall");
            u.ShowMessage(MsgKind.Success, "Holo удалён", "Приложение удалено. Вход и настройки остались — если установите Holo снова, всё будет на месте.", null, "Готово", null, null, null);
            u.Shot(outDir, "9-removed");
            u.Close();
        }

        /// <summary>Дать доиграть коротким анимациям (переключатели, переходы) перед снимком.</summary>
        static void Pump(int ms)
        {
            var frame = new System.Windows.Threading.DispatcherFrame();
            var t = new System.Windows.Threading.DispatcherTimer { Interval = TimeSpan.FromMilliseconds(ms) };
            t.Tick += (s, e) =>
            {
                t.Stop();
                frame.Continue = false;
            };
            t.Start();
            System.Windows.Threading.Dispatcher.PushFrame(frame);
        }

        void Shot(string outDir, string name)
        {
            Pump(400);
            UpdateLayout();
            double scale = 1.5;
            int w = (int)(ActualWidth * scale), h = (int)(ActualHeight * scale);
            var layer = new RenderTargetBitmap(w, h, 96 * scale, 96 * scale, PixelFormats.Pbgra32);
            layer.Render(this);
            // Подкладываем «рабочий стол», чтобы были видны тень и скругления.
            var dv = new DrawingVisual();
            using (var dc = dv.RenderOpen())
            {
                var rect = new Rect(0, 0, ActualWidth, ActualHeight);
                dc.DrawRectangle(new LinearGradientBrush(Color.FromRgb(0x2A, 0x2F, 0x3D), Color.FromRgb(0x1C, 0x20, 0x2B), 45), null, rect);
                dc.DrawImage(layer, rect);
            }
            var final = new RenderTargetBitmap(w, h, 96 * scale, 96 * scale, PixelFormats.Pbgra32);
            final.Render(dv);
            var enc = new PngBitmapEncoder();
            enc.Frames.Add(BitmapFrame.Create(final));
            using (var fs = File.Create(Path.Combine(outDir, name + ".png"))) enc.Save(fs);
        }
    }
}
