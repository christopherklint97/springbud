import SafariServices
import SpringbudKit
import SwiftUI
import WebKit

/// The server's own Connections page (apps the agent may use), shown in a web view that is
/// signed in with this iPhone's token. The token is handed over in a script that only runs on
/// the server's origin and writes it to the page's local storage, the same place the web app
/// keeps it, so it never appears in a URL. The web view keeps no data after it closes.
///
/// Sign-in pages of other sites (OAuth) open in Safari, since many providers refuse embedded
/// web views; the page reloads when Safari is closed.
struct ConnectionsView: View {
    @Environment(AppModel.self) private var model
    @State private var external: ExternalPage?
    @State private var reloadToken = 0

    var body: some View {
        Group {
            if let paired = model.paired, let token = model.credentials.token {
                ConnectionsWebView(
                    server: paired.serverURL, token: token,
                    reloadToken: reloadToken, openExternal: { external = ExternalPage(url: $0) }
                )
                .ignoresSafeArea(edges: .bottom)
            } else {
                ContentUnavailableView("Not paired", systemImage: "link")
            }
        }
        .navigationTitle("Connections")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $external, onDismiss: { reloadToken += 1 }) { page in
            SafariView(url: page.url).ignoresSafeArea()
        }
    }
}

private struct ExternalPage: Identifiable {
    let url: URL
    var id: String { url.absoluteString }
}

private struct SafariView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        let config = SFSafariViewController.Configuration()
        config.entersReaderIfAvailable = false
        return SFSafariViewController(url: url, configuration: config)
    }

    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}

private struct ConnectionsWebView: UIViewRepresentable {
    let server: URL
    let token: String
    let reloadToken: Int
    let openExternal: (URL) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(origin: WebHandoff.origin(of: server), openExternal: openExternal)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let content = WKUserContentController()
        content.addUserScript(WKUserScript(
            source: WebHandoff.tokenScript(origin: WebHandoff.origin(of: server), token: token),
            injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .defaultClient
        ))
        content.addUserScript(WKUserScript(
            source: Self.focusScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient
        ))
        config.userContentController = content
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.allowsBackForwardNavigationGestures = false
        context.coordinator.lastReload = reloadToken
        view.load(URLRequest(url: server.appending(path: "/")))
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.openExternal = openExternal
        if context.coordinator.lastReload != reloadToken {
            context.coordinator.lastReload = reloadToken
            view.reload()
        }
    }

    /// Shows only the Connections section of the web app, opened, and hides unpairing (that
    /// would unpair this iPhone's token). Uses the CSSOM, which the page's CSP allows.
    static let focusScript = """
    (function () {
      function focus() {
        var main = document.getElementById('main');
        var conn = document.getElementById('connections');
        if (!main || !conn) return;
        Array.prototype.forEach.call(main.children, function (el) {
          if (el !== conn && !el.contains(conn)) el.style.display = 'none';
        });
        if (conn.tagName === 'DETAILS') conn.open = true;
        document.querySelectorAll('button.danger').forEach(function (b) { b.style.display = 'none'; });
      }
      focus();
      new MutationObserver(focus).observe(document.documentElement, { childList: true, subtree: true });
    })();
    """

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        let origin: String
        var openExternal: (URL) -> Void
        var lastReload = 0

        init(origin: String, openExternal: @escaping (URL) -> Void) {
            self.origin = origin
            self.openExternal = openExternal
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            guard let url = navigationAction.request.url else { return .cancel }
            if url.scheme == "about" { return .allow }
            if WebHandoff.origin(of: url) == origin { return .allow }
            // Sub-frames of other sites are not expected; top-level sign-ins go to Safari.
            if navigationAction.targetFrame?.isMainFrame ?? true, url.scheme == "https" {
                openExternal(url)
            }
            return .cancel
        }
    }
}

/// Hands the device token to the server's web app without putting it in a URL.
enum WebHandoff {
    static func origin(of url: URL) -> String {
        var c = URLComponents()
        c.scheme = url.scheme
        c.host = url.host()
        c.port = url.port
        return c.string ?? ""
    }

    /// JSON-encodes a string for embedding in a script.
    static func jsString(_ s: String) -> String {
        let data = (try? JSONEncoder().encode(s)) ?? Data("\"\"".utf8)
        return String(decoding: data, as: UTF8.self)
    }

    static func tokenScript(origin: String, token: String) -> String {
        """
        (function () {
          if (location.origin !== \(jsString(origin))) return;
          try { localStorage.setItem('springbud.token', \(jsString(token))); } catch (e) {}
        })();
        """
    }
}
