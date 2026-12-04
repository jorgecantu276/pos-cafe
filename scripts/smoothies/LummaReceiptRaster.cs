using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

public sealed class LummaReceiptTooLongException : Exception { }

public sealed class LummaReceiptRaster : IDisposable {
    private const int Width = 384;
    private const int MaximumHeight = 4096;
    private const int BandHeight = 96;
    private const int Scale = 3;
    private const int LanczosRadius = 3;
    private const int SampleRadius = LanczosRadius * Scale;
    private static readonly double[] RasterWeights = CreateRasterWeights();
    private readonly GraphicsPath drawing = new GraphicsPath(FillMode.Winding);
    private readonly Dictionary<string, FontFamily> fonts = new Dictionary<string, FontFamily>();
    private readonly Dictionary<int, byte[]> artwork = new Dictionary<int, byte[]>();
    private readonly int left;
    private readonly int right;
    private const string Font = "Segoe UI";
    private const string Semibold = "Segoe UI Semibold";

    private LummaReceiptRaster(bool sale) {
        left = 18;
        right = sale ? 366 : 367;
    }

    private FontFamily Face(string name, bool bold) {
        FontFamily family;
        if (!fonts.TryGetValue(name, out family)) {
            family = new FontFamily(name);
            fonts.Add(name, family);
        }
        if (!String.Equals(family.Name, name, StringComparison.Ordinal) || !family.IsStyleAvailable(bold ? FontStyle.Bold : FontStyle.Regular))
            throw new InvalidOperationException("The enrolled receipt font is unavailable: " + name);
        return family;
    }

    private GraphicsPath Glyphs(string value, string name, float size, bool bold) {
        var family = Face(name, bold);
        var path = new GraphicsPath();
        try {
            using (var format = StringFormat.GenericTypographic) {
                path.AddString(value, family, (int)(bold ? FontStyle.Bold : FontStyle.Regular), size, PointF.Empty, format);
            }
            return path;
        } catch { path.Dispose(); throw; }
    }

    private float Measure(string value, string font, float size, bool bold) {
        using (var glyphs = Glyphs(value, font, size, bold)) return glyphs.GetBounds().Width;
    }

    private static void Fit(float x, float y, float w, float h) {
        if (x < 0 || x + w > Width + 0.01f || y < 0)
            throw new InvalidOperationException("Receipt exceeds the printable area");
        if (y + h > MaximumHeight) throw new LummaReceiptTooLongException();
    }

    private void Text(string value, float x, float y, string font, float size, bool bold = false, int align = 0) {
        if (String.IsNullOrWhiteSpace(value)) return;
        using (var glyphs = Glyphs(value, font, size, bold)) {
            MoveGlyphs(glyphs, x, y, align);
        }
    }

    private void MoveGlyphs(GraphicsPath glyphs, float x, float y, int align) {
        var bounds = glyphs.GetBounds();
        x -= align == 1 ? bounds.Width / 2 : align == 2 ? bounds.Width : 0;
        Fit(x, y, bounds.Width, bounds.Height);
        using (var translation = new Matrix()) {
            translation.Translate(x - bounds.Left, y - bounds.Top);
            glyphs.Transform(translation);
            drawing.AddPath(glyphs, false);
        }
    }

    private void PlaceArtwork(Bitmap sprite, int sourceY, int height, int targetY) {
        Fit(0, targetY, Width, height);
        for (int row = 0; row < height; row++) {
            var packed = new byte[Width / 8];
            for (int x = 0; x < Width; x++) {
                if (sprite.GetPixel(x, sourceY + row).R == 0)
                    packed[x / 8] |= (byte)(0x80 >> (x % 8));
            }
            artwork.Add(targetY + row, packed);
        }
    }

    private void Rule(int y, int inset = 0) {
        int width = Width - left * 2 - inset * 2;
        Fit(left + inset, y, width, 1);
        drawing.AddRectangle(new Rectangle(left + inset, y, width, 1));
    }

    private List<string> Wrap(string text, int width, string font, float size, bool bold) {
        var lines = new List<string>();
        string line = "";
        foreach (var word in text.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries)) {
            var phrase = line.Length > 0 ? line + " " + word : word;
            if (Measure(phrase, font, size, bold) <= width) { line = phrase; continue; }
            if (line.Length > 0) lines.Add(line);
            line = "";
            var letters = StringInfo.GetTextElementEnumerator(word);
            while (letters.MoveNext()) {
                var letter = letters.GetTextElement();
                if (Measure(line + letter, font, size, bold) > width) {
                    if (line.Length == 0) throw new InvalidOperationException("Receipt character exceeds the printable area");
                    lines.Add(line);
                    line = "";
                }
                line += letter;
            }
        }
        if (line.Length > 0) lines.Add(line);
        return lines;
    }

    private int Flow(string value, int x, int y, int width, string font, float size, bool bold, int spacing, int align = 0) {
        foreach (var part in Wrap(value, width, font, size, bold)) {
            Text(part, x, y, font, size, bold, align);
            y += spacing;
        }
        return y;
    }

    private int Amount(string label, string amount, int y, string font, float size, bool bold, int spacing,
        int margin = 0, bool alignLastLine = false, float amountSize = 0, int columnGap = 8) {
        int x = left + margin;
        if (String.IsNullOrEmpty(amount)) return Flow(label, x, y, right - x, font, size, bold, spacing);
        if (amountSize == 0) amountSize = size;
        int available = right - x;
        int amountWidth = (int)Math.Ceiling(Measure(amount, font, amountSize, bold));
        if (amountWidth > available) throw new InvalidOperationException("Receipt amount exceeds the printable area");
        int labelWidth = available - amountWidth - columnGap;
        if (labelWidth < 110) {
            y = Flow(label, x, y, available, font, size, bold, spacing);
            Text(amount, right, y, font, amountSize, bold, 2);
            return y + spacing;
        }
        var lines = Wrap(label, labelWidth, font, size, bold);
        int amountY = alignLastLine && lines.Count > 1 ? y + (lines.Count - 1) * spacing : y;
        Text(amount, right, amountY, font, amountSize, bold, 2);
        foreach (var line in lines) {
            Text(line, x, y, font, size, bold);
            y += spacing;
        }
        return lines.Count == 0 ? y + spacing : y;
    }

    private int Sale(Bitmap sprite, string[] headings, string[] styles, string[] lines, string[] amounts, bool test) {
        // Immutable graphic strips from the approved P09 paper proof. The sale body is always dynamic.
        PlaceArtwork(sprite, 0, 170, 0);
        int y = 184, section = 0, footerRows = 0;
        foreach (string heading in headings) {
            Text(heading, Width / 2, y - 7, Font, 16, true, 1);
            y += 27;
        }
        bool columns = false, modifiers = false;
        for (int i = 0; i < lines.Length; i++) {
            string text = lines[i], style = styles[i], amount = amounts[i];
            if (style == "brand" || style == "receipt-heading") continue;
            if (style == "separator") {
                section++;
                if (section == 2) y += 13;
                PlaceArtwork(sprite, 170, 3, y);
                y += section == 1 ? 22 : 29;
            } else if (style == "drink") {
                if (!columns) {
                    PlaceArtwork(sprite, 173, 26, y + 2);
                    y += 39;
                    columns = true;
                }
                var size = Regex.Match(text, @"\s+(\d+(?:[.,]\d+)?\s*(?:oz|ml|l))$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
                y = Amount(size.Success ? text.Substring(0, size.Index) : text, amount, y, Font, 21, true, 25, 0, false, 22, 9);
                if (size.Success) y = Flow(size.Groups[1].Value, 44, y, right - 44, Font, 21, false, 25);
                modifiers = false;
            } else if (style == "modifier") {
                if (!modifiers) y += 17;
                modifiers = true;
                y = Amount(text.TrimStart(), amount, y, Semibold, 23, false, 45, 24, false, 23, 9);
            } else if (style == "receipt-total") {
                y = Amount(text, amount, y, Font, 32, true, 40) + 20;
            } else if (style == "footer") {
                bool first = footerRows++ == 0;
                if (first) { PlaceArtwork(sprite, 199, 34, y + 3); y += 44; }
                y = Flow(text, Width / 2, y, Width - left * 2, Semibold, first ? 23 : 22, false, 31, 1);
            } else if (section >= 2 && style == "heading") {
                y = Amount(text, amount, y, Font, 27, true, 27);
            } else {
                bool received = section == 2 && text == "Recibido";
                bool folio = section == 1 && text.StartsWith("Folio ", StringComparison.Ordinal);
                y = Amount(text, amount, y, Semibold, received ? 24 : folio ? 25 : 20, false,
                    received ? 54 : folio ? 32 : 28);
            }
        }
        if (section != 2 || footerRows != 2 || !columns) throw new InvalidOperationException("Receipt sections are incomplete");
        if (test) Text("PRUEBA / NO ES UNA VENTA", Width / 2, y + 22, Font, 15, true, 1);
        return y + 59;
    }

    private int Cut(Bitmap sprite, string[] styles, string[] lines, string[] amounts, bool test) {
        // The approved P04 crop includes only the title; all figures come from the saved cut.
        PlaceArtwork(sprite, 233, 115, 0);
        int y = 120, section = 0;
        for (int i = 0; i < lines.Length; i++) {
            string text = lines[i], style = styles[i];
            string amount = Regex.Replace(amounts[i], @"(?<=\d)(?=(?:\d{3})+\.)", ",");
            if (style == "brand" || (style == "receipt-heading" && text == "CORTE DE CAJA (Z)")) continue;
            if (style == "receipt-heading") {
                Text(text, Width / 2, y, Font, 16, true, 1);
                y += 24;
            } else if (style == "separator") {
                section++;
                if (section > 1) y += section == 3 ? 3 : 1;
                Rule(y);
                y += section % 2 == 0 ? 18 : 17;
            } else if (style == "footer") {
                if (text.StartsWith("____", StringComparison.Ordinal)) { Rule(y, 63); y += 15; }
                else {
                    bool signature = text.StartsWith("Firma", StringComparison.Ordinal);
                    y = Flow(text, Width / 2, y, Width - left * 2, Semibold, signature ? 19 : 18, false, 39, 1);
                }
            } else if (style == "receipt-total") {
                y = Amount(text, amount, y + 16, Font, 24, true, 34, 0, true, 24, 6);
            } else {
                bool bold = style == "heading";
                int indent = text.StartsWith("  ", StringComparison.Ordinal) ? 18 : 0;
                bool group = bold && amount.Length == 0;
                bool folio = section == 1 && text.StartsWith("Folio:", StringComparison.Ordinal);
                float size = group ? 21 : folio || amount.Length > 0 ? 22 : 20;
                int step = group ? (section == 2 ? 42 : 43) : section == 1 ? 31 : amount.Length == 0 ? 34 : 35;
                y = Amount(text.TrimStart(), amount, y, bold ? Font : Semibold, size, bold, step, indent, true, size, 6);
            }
        }
        if (section != 4) throw new InvalidOperationException("Cash cut sections are incomplete");
        if (test) Text("PRUEBA / NO ES UN CORTE REAL", Width / 2, y, Font, 15, true, 1);
        return y + 31;
    }

    private static double Sinc(double value) {
        double angle = Math.PI * value;
        return value == 0 ? 1 : Math.Sin(angle) / angle;
    }

    private static double[] CreateRasterWeights() {
        // For 3:1 reduction the centre sample lands at raw dot 3*x+1.
        // Widen the Lanczos window at the input resolution to avoid aliasing.
        var filter = new double[SampleRadius * 2 - 1];
        double sum = 0;
        for (int i = 0; i < filter.Length; i++) {
            double offset = (double)(i - (SampleRadius - 1)) / Scale;
            filter[i] = Sinc(offset) * Sinc(offset / LanczosRadius);
            sum += filter[i];
        }
        for (int i = 0; i < filter.Length; i++) filter[i] /= sum;
        return filter;
    }

    private static void ShrinkHorizontal(byte[] pixels, byte[] horizontal, int stride, int height) {
        int rawWidth = Width * Scale;
        for (int y = 0; y < height; y++) {
            int source = y * stride;
            for (int x = 0; x < Width; x++) {
                int leftSample = x * Scale + Scale / 2 - (SampleRadius - 1);
                double value = 0;
                for (int tap = 0; tap < RasterWeights.Length; tap++) {
                    int sample = leftSample + tap;
                    value += RasterWeights[tap] * (sample >= 0 && sample < rawWidth ? pixels[source + sample * 3] : 255);
                }
                horizontal[y * Width + x] = (byte)Math.Max(0, Math.Min(255, Math.Round(value)));
            }
        }
    }

    private byte[] Encode(int height, int cutoff) {
        Fit(0, 0, Width, height);
        int paddedBandHeight = (BandHeight + LanczosRadius * 2) * Scale;
        using (var bitmap = new Bitmap(Width * Scale, paddedBandHeight, PixelFormat.Format24bppRgb))
        using (var output = new MemoryStream()) {
            var pixels = new byte[bitmap.Width * bitmap.Height * 3];
            var horizontal = new byte[Width * bitmap.Height];
            output.WriteByte(0x1b);
            output.WriteByte(0x40);
            for (int top = 0; top < height; top += BandHeight) {
                int rows = Math.Min(BandHeight, height - top);
                using (var graphics = Graphics.FromImage(bitmap))
                using (var origin = new Matrix(Scale, 0, 0, Scale, 0, (LanczosRadius - top) * Scale)) {
                    graphics.Clear(Color.White);
                    graphics.SmoothingMode = SmoothingMode.AntiAlias;
                    graphics.Transform = origin;
                    graphics.FillPath(Brushes.Black, drawing);
                }
                var locked = bitmap.LockBits(new Rectangle(Point.Empty, bitmap.Size), ImageLockMode.ReadOnly, bitmap.PixelFormat);
                try {
                    if (locked.Stride != bitmap.Width * 3) throw new InvalidOperationException("Unexpected printer bitmap stride");
                    Marshal.Copy(locked.Scan0, pixels, 0, pixels.Length);
                } finally { bitmap.UnlockBits(locked); }
                ShrinkHorizontal(pixels, horizontal, locked.Stride, (rows + LanczosRadius * 2) * Scale);
                var header = new byte[] { 0x1d, 0x76, 0x30, 0, Width / 8, 0, (byte)rows, 0 };
                output.Write(header, 0, header.Length);
                for (int y = 0; y < rows; y++) {
                    byte[] graphic;
                    artwork.TryGetValue(top + y, out graphic);
                    for (int x = 0; x < Width; x += 8) {
                        byte packed = graphic == null ? (byte)0 : graphic[x / 8];
                        for (int bit = 0; bit < 8; bit++) {
                            double brightness = 0;
                            int first = (y * Scale + Scale / 2 + 1) * Width + x + bit;
                            for (int tap = 0; tap < RasterWeights.Length; tap++)
                                brightness += RasterWeights[tap] * horizontal[first + tap * Width];
                            if (Math.Round(brightness) < cutoff) packed |= (byte)(0x80 >> bit);
                        }
                        output.WriteByte(packed);
                    }
                }
            }
            for (int i = 0; i < 5; i++) output.WriteByte(10);
            return output.ToArray();
        }
    }

    public static byte[] Render(string kind, string[] headings, string[] styles, string[] lines, string[] amounts, bool testOnly, string artworkPath) {
        if ((kind != "sale" && kind != "cut") || lines.Length == 0 ||
            styles.Length != lines.Length || amounts.Length != lines.Length) throw new ArgumentException("Invalid receipt graphic plan");
        bool sale = kind == "sale";
        using (var renderer = new LummaReceiptRaster(sale))
        using (var sprite = new Bitmap(artworkPath)) {
            if (sprite.Width != Width || sprite.Height != 348 || sprite.PixelFormat != PixelFormat.Format1bppIndexed)
                throw new ArgumentException("Invalid Lumma Fresh receipt artwork");
            renderer.Face(Font, true);
            renderer.Face(Semibold, false);
            if (sale) renderer.Face(Font, false);
            if (lines.Length > 512) throw new LummaReceiptTooLongException();
            int height = sale ? renderer.Sale(sprite, headings, styles, lines, amounts, testOnly)
                : renderer.Cut(sprite, styles, lines, amounts, testOnly);
            return renderer.Encode(height, sale ? 132 : 120);
        }
    }

    public void Dispose() {
        drawing.Dispose();
        foreach (var family in fonts.Values) family.Dispose();
    }
}
