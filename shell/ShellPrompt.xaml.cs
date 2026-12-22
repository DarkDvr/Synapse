using System.Windows;
using System.Windows.Media;

namespace Synapse;

/// <summary>
/// The shell's own confirmation and notice dialog.
///
/// It is an opaque WPF window with Display text formatting and ClearType forced on, instead
/// of the native message box whose GDI font rendered blurry beside Synapse's page. It also
/// keeps Exit to one plain confirmation: no server refusal or nested error notice.
/// </summary>
public partial class ShellPrompt : Window
{
    public bool Accepted { get; private set; }

    ShellPrompt(string title, string message, string acceptLabel, string? cancelLabel, bool destructive)
    {
        InitializeComponent();
        Title = title;
        Heading.Text = title;
        BodyText.Text = message;
        AcceptButton.Content = acceptLabel;
        if (destructive)
        {
            AcceptButton.Background = new SolidColorBrush(Color.FromRgb(0xF0, 0x56, 0x3F));
            AcceptButton.BorderBrush = new SolidColorBrush(Color.FromRgb(0xFF, 0x7A, 0x66));
        }
        if (string.IsNullOrEmpty(cancelLabel))
        {
            CancelButton.Visibility = Visibility.Collapsed;
            AcceptButton.IsDefault = true;
            Loaded += (_, _) => AcceptButton.Focus();
        }
        else
        {
            CancelButton.Content = cancelLabel;
            CancelButton.IsDefault = true;
            Loaded += (_, _) => CancelButton.Focus();
        }
    }

    static bool? ShowOwned(ShellPrompt dialog, Window? owner)
    {
        if (owner is { IsVisible: true })
        {
            dialog.Owner = owner;
            dialog.WindowStartupLocation = WindowStartupLocation.CenterOwner;
        }
        else
        {
            dialog.WindowStartupLocation = WindowStartupLocation.CenterScreen;
        }
        return dialog.ShowDialog();
    }

    internal static bool Ask(Window? owner, string title, string message, string acceptLabel, string cancelLabel, bool destructive = true)
    {
        var dialog = new ShellPrompt(title, message, acceptLabel, cancelLabel, destructive);
        return ShowOwned(dialog, owner) == true && dialog.Accepted;
    }

    internal static void Tell(Window? owner, string title, string message, string acceptLabel = "OK")
    {
        var dialog = new ShellPrompt(title, message, acceptLabel, null, false);
        ShowOwned(dialog, owner);
    }

    void OnAccept(object sender, RoutedEventArgs e)
    {
        Accepted = true;
        DialogResult = true;
    }

    void OnCancel(object sender, RoutedEventArgs e)
    {
        Accepted = false;
        DialogResult = false;
    }
}
