using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace HoloSetup
{
    /// <summary>
    /// Что лежит в хвосте установщика: [заготовка exe][zip с приложением][манифест][длина манифеста: 4 байта][метка 16 байт].
    /// Метка в самом конце: если файл скачался не полностью, её нет — это видно сразу, до установки.
    /// </summary>
    public sealed class Manifest
    {
        public string Version = "";
        public string Name = "Holo";
        public string Exe = "Holo.exe";
        public long Offset;
        public long Length;
        public string Sha256 = "";
        public int Files;
        public long Unpacked;

        public static readonly byte[] Magic = Encoding.ASCII.GetBytes("HOLOSETUP/PAYLD1");

        /// <summary>Прочитать манифест; null — архива нет (деинсталлятор) или файл обрезан/повреждён (problem).</summary>
        public static Manifest Read(string exe, out string problem)
        {
            problem = null;
            try
            {
                using (var fs = new FileStream(exe, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                {
                    long len = fs.Length;
                    if (len < Magic.Length + 4)
                    {
                        problem = "файл слишком короткий";
                        return null;
                    }
                    var tail = new byte[Magic.Length + 4];
                    fs.Seek(len - tail.Length, SeekOrigin.Begin);
                    ReadExactly(fs, tail, tail.Length);
                    for (int i = 0; i < Magic.Length; i++)
                    {
                        if (tail[4 + i] != Magic[i])
                        {
                            problem = "нет служебной метки в конце файла — он скачан не полностью";
                            return null;
                        }
                    }
                    int mlen = BitConverter.ToInt32(tail, 0);
                    if (mlen <= 0 || mlen > 64 * 1024 || mlen > len - tail.Length)
                    {
                        problem = "повреждён манифест";
                        return null;
                    }
                    var mb = new byte[mlen];
                    fs.Seek(len - tail.Length - mlen, SeekOrigin.Begin);
                    ReadExactly(fs, mb, mlen);
                    var m = Parse(Encoding.UTF8.GetString(mb));
                    if (m.Offset <= 0 || m.Length <= 0 || m.Offset + m.Length + mlen + tail.Length != len)
                    {
                        problem = "размер файла не сходится с манифестом";
                        return null;
                    }
                    return m;
                }
            }
            catch (Exception ex)
            {
                problem = ex.Message;
                return null;
            }
        }

        static Manifest Parse(string text)
        {
            var d = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var raw in text.Split('\n'))
            {
                var line = raw.Trim();
                int eq = line.IndexOf('=');
                if (eq > 0) d[line.Substring(0, eq)] = line.Substring(eq + 1);
            }
            string v;
            var m = new Manifest();
            if (d.TryGetValue("version", out v)) m.Version = v;
            if (d.TryGetValue("name", out v)) m.Name = v;
            if (d.TryGetValue("exe", out v)) m.Exe = v;
            if (d.TryGetValue("offset", out v)) m.Offset = long.Parse(v, CultureInfo.InvariantCulture);
            if (d.TryGetValue("length", out v)) m.Length = long.Parse(v, CultureInfo.InvariantCulture);
            if (d.TryGetValue("sha256", out v)) m.Sha256 = v.ToLowerInvariant();
            if (d.TryGetValue("files", out v)) m.Files = int.Parse(v, CultureInfo.InvariantCulture);
            if (d.TryGetValue("unpacked", out v)) m.Unpacked = long.Parse(v, CultureInfo.InvariantCulture);
            return m;
        }

        /// <summary>SHA-256 архива: повреждение посередине (а не только обрезанный конец) тоже ловим до установки.</summary>
        public bool Verify(string exe, Action<double> progress)
        {
            using (var fs = new FileStream(exe, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var sha = SHA256.Create())
            {
                fs.Seek(Offset, SeekOrigin.Begin);
                var buf = new byte[4 * 1024 * 1024];
                long left = Length;
                while (left > 0)
                {
                    int n = fs.Read(buf, 0, (int)Math.Min(buf.Length, left));
                    if (n <= 0) return false;
                    sha.TransformBlock(buf, 0, n, null, 0);
                    left -= n;
                    progress?.Invoke(1.0 - (double)left / Length);
                }
                sha.TransformFinalBlock(new byte[0], 0, 0);
                var hex = new StringBuilder(64);
                foreach (var b in sha.Hash) hex.Append(b.ToString("x2"));
                return hex.ToString() == Sha256;
            }
        }

        public Stream OpenPayload(string exe)
        {
            var fs = new FileStream(exe, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            return new SubStream(fs, Offset, Length);
        }

        static void ReadExactly(Stream s, byte[] buf, int count)
        {
            int got = 0;
            while (got < count)
            {
                int n = s.Read(buf, got, count - got);
                if (n <= 0) throw new EndOfStreamException();
                got += n;
            }
        }
    }

    /// <summary>Окно внутри файла: zip читается прямо из установщика, без распаковки во временную папку.</summary>
    sealed class SubStream : Stream
    {
        readonly Stream inner;
        readonly long start, length;
        long pos;

        public SubStream(Stream inner, long start, long length)
        {
            this.inner = inner;
            this.start = start;
            this.length = length;
            inner.Seek(start, SeekOrigin.Begin);
        }

        public override bool CanRead => true;
        public override bool CanSeek => true;
        public override bool CanWrite => false;
        public override long Length => length;

        public override long Position
        {
            get => pos;
            set => Seek(value, SeekOrigin.Begin);
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            long left = length - pos;
            if (left <= 0) return 0;
            if (count > left) count = (int)left;
            inner.Seek(start + pos, SeekOrigin.Begin);
            int n = inner.Read(buffer, offset, count);
            pos += n;
            return n;
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            long target = origin == SeekOrigin.Begin ? offset : origin == SeekOrigin.Current ? pos + offset : length + offset;
            if (target < 0 || target > length) throw new IOException("Выход за пределы архива");
            pos = target;
            return pos;
        }

        public override void Flush() { }
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            if (disposing) inner.Dispose();
            base.Dispose(disposing);
        }
    }

    static class Log
    {
        static readonly string file = Path.Combine(Path.GetTempPath(), "HoloSetup.log");

        public static void Write(string line)
        {
            try
            {
                File.AppendAllText(file, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff ") + line + Environment.NewLine, Encoding.UTF8);
            }
            catch
            {
                /* журнал не обязателен */
            }
        }

        public static string FilePath => file;
    }
}
