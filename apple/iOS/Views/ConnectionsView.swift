import SpringbudKit
import SwiftUI
import WebKit

/// The server's own Connections page (your agent accounts and the apps they may use), shown in a
/// web view that is signed in with this iPhone's token. The token is handed over in a script that
/// only runs on the server's origin and writes it to the page's local storage, the same place the
/// web app keeps it, so it never appears in a URL. The web view keeps no data after it closes.
///
/// Apps' sign-in pages (OAuth) open in the same web view: the server ties a sign-in to the
/// browser that started it.
struct ConnectionsView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            if let paired = model.paired, let token = model.credentials.token {
                ConnectionsWebView(server: paired.serverURL, token: token)
                    .ignoresSafeArea(edges: .bottom)
            } else {
                ContentUnavailableView("Not paired", systemImage: "link")
            }
        }
        .navigationTitle("Connections")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct ConnectionsWebView: UIViewRepresentable {
    let server: URL
    let token: String

    func makeCoordinator() -> Coordinator {
        Coordinator(origin: WebHandoff.origin(of: server))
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
        view.load(URLRequest(url: server.appending(path: "/")))
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    /// Shows only the Connections section of the web app, opened, and nothing around it (so no
    /// unpair button, which would unpair this iPhone). Uses the CSSOM, which the page's CSP allows.
    static let focusScript = """
    (function () {
      function focus() {
        var main = document.getElementById('main');
        var conn = document.getElementById('connections');
        if (!main || !conn) return;
        for (var node = conn; node && node !== main; node = node.parentElement) {
          var parent = node.parentElement;
          if (!parent) break;
          Array.prototype.forEach.call(parent.children, function (el) {
            if (el !== node && el.style.display !== 'none') el.style.display = 'none';
          });
        }
        if (conn.tagName === 'DETAILS' && !conn.open) conn.open = true;
      }
      focus();
      new MutationObserver(focus).observe(document.documentElement, { childList: true, subtree: true });
    })();
    """

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        let origin: String

        init(origin: String) {
            self.origin = origin
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            guard let url = navigationAction.request.url else { return .cancel }
            if url.scheme == "about" || WebHandoff.origin(of: url) == origin { return .allow }
            // Apps' sign-in pages; nothing but https.
            return url.scheme == "https" ? .allow : .cancel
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
