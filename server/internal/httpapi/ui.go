package httpapi

import (
	"embed"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"
)

//go:embed static
var uiFiles embed.FS

var staticUI, _ = fs.Sub(uiFiles, "static")

// uiHandler serves the embedded WebUI. All state and authorization remain in
// the authenticated /v1 Server APIs; the browser is only a management client.
func (s *Server) uiHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	name := strings.TrimPrefix(path.Clean("/"+strings.TrimPrefix(r.URL.Path, "/ui/")), "/")
	if name == "." || name == "" { name = "index.html" }
	file, err := staticUI.Open(name)
	if err != nil {
		if path.Ext(name) != "" { http.NotFound(w, r); return }
		file, err = staticUI.Open("index.html")
		if err != nil { http.Error(w, "WebUI assets unavailable", 500); return }
		name = "index.html"
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.IsDir() { http.NotFound(w, r); return }
	contentType := mime.TypeByExtension(path.Ext(name))
	if contentType == "" { contentType = "application/octet-stream" }
	if strings.HasSuffix(name, ".js") { contentType = "text/javascript; charset=utf-8" }
	if strings.HasSuffix(name, ".css") { contentType = "text/css; charset=utf-8" }
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
	http.ServeContent(w, r, path.Base(name), info.ModTime(), file.(interface { Read([]byte) (int, error) }))
}
