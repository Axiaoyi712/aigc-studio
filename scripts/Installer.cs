using System;
using System.IO;
using System.IO.Compression;
using System.Drawing;
using System.Diagnostics;
using System.Reflection;
using System.Windows.Forms;

[assembly: AssemblyTitle("我的 AIGC 安装程序")]
[assembly: AssemblyProduct("我的 AIGC")]
[assembly: AssemblyVersion("0.13.1.0")]

internal static class Installer
{
    private const string Launcher = "启动我的AIGC.cmd";

    private static string Extract(string folder)
    {
        if (String.IsNullOrWhiteSpace(folder) || !Path.IsPathRooted(folder))
            throw new IOException("请选择本机的完整路径。");
        string root = Path.GetFullPath(folder.Trim());
        if (root.StartsWith(@"\\") || root.Length > 120 || root == Path.GetPathRoot(root))
            throw new IOException("请在本机磁盘选择一个较短的文件夹路径。");
        if (Directory.Exists(root) && (Directory.GetFileSystemEntries(root).Length != 0 ||
            (File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0))
            throw new IOException("请选择空文件夹。已有安装请直接双击目录中的启动我的AIGC.cmd。");
        Directory.CreateDirectory(root);
        string prefix = root.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("studio.zip"))
        using (ZipArchive zip = new ZipArchive(stream, ZipArchiveMode.Read, false, System.Text.Encoding.UTF8))
        {
            foreach (ZipArchiveEntry entry in zip.Entries)
            {
                string name = entry.FullName;
                string path = Path.GetFullPath(Path.Combine(root, name));
                if (!path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
                    name.Contains(":") || name.Contains("..") || Path.IsPathRooted(name))
                    throw new IOException("安装包中的文件路径无效。");
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                using (Stream input = entry.Open())
                using (var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write))
                    input.CopyTo(output);
            }
        }
        string launcher = Path.Combine(root, Launcher);
        if (!File.Exists(launcher)) throw new IOException("安装包不完整，请重新下载。");
        return launcher;
    }

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length != 0)
        {
            if (args.Length != 2 || args[0] != "--extract") return 2;
            try { Extract(args[1]); return 0; }
            catch { return 1; }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var form = new Form())
        {
            form.Text = "我的 AIGC · Windows 安装";
            form.StartPosition = FormStartPosition.CenterScreen;
            form.Font = new Font("Microsoft YaHei UI", 10F);
            form.AutoScaleMode = AutoScaleMode.Font;
            form.ClientSize = new Size(570, 228);
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.MinimizeBox = false;
            form.MaximizeBox = false;
            var title = new Label { Text="选择工作台安装位置", AutoSize=true, Left=22, Top=18, Font=new Font(form.Font.FontFamily,14,FontStyle.Bold) };
            var path = new TextBox { Left=26, Top=68, Width=411, Text=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),@"MyAIGC\Studio") };
            var browse = new Button { Text="更改位置", Left=447, Top=65, Width=96, Height=32 };
            var hint = new Label { Text="请选择空文件夹。安装后将打开本机向导，可复用已有 ComfyUI。\n模型由你自行勾选，安装程序不会下载模型。", Left=24, Top=109, Width=530, Height=54 };
            var install = new Button { Text="安装并启动", Left=394, Top=174, Width=149, Height=36 };
            browse.Click += delegate {
                using (var picker = new FolderBrowserDialog { Description="选择父目录，程序会在里面建立 MyAIGC 文件夹。" })
                    if (picker.ShowDialog(form)==DialogResult.OK)
                        path.Text = Path.Combine(picker.SelectedPath,"MyAIGC");
            };
            install.Click += delegate {
                install.Enabled = false;
                try
                {
                    string entry = Extract(path.Text);
                    Process.Start(new ProcessStartInfo(entry) { WorkingDirectory=Path.GetDirectoryName(entry), UseShellExecute=true });
                    form.DialogResult = DialogResult.OK;
                }
                catch (Exception ex)
                {
                    MessageBox.Show(form,ex.Message,"安装或启动未完成",MessageBoxButtons.OK,MessageBoxIcon.Warning);
                    install.Enabled = true;
                }
            };
            form.Controls.AddRange(new Control[]{title,path,browse,hint,install});
            form.AcceptButton = install;
            return form.ShowDialog()==DialogResult.OK ? 0 : 2;
        }
    }
}
