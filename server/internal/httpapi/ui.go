package httpapi

import (
	"bytes"
	"compress/gzip"
	"embed"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
)

//go:embed static
var uiFiles embed.FS

var staticUI, _ = fs.Sub(uiFiles, "static")

// uiHandler serves the embedded single-page management client. The browser
// talks only to authenticated /v1 APIs; it is not a second control plane.
// Extension-less paths fall back to index.html for client-side navigation.
func (s *Server) uiHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	name := strings.TrimPrefix(r.URL.Path, "/ui/")
	name = strings.TrimPrefix(path.Clean("/"+name), "/")
	requestedName := name
	serveName := requestedName
	compressed := false
	if name == "app.js" {
		name, compressed = "app.js.gz", true
	}
	if name == "styles.css" {
		name, compressed = "styles.css.gz", true
	}
	if name == "" || name == "." {
		name = "index.html"
		serveName = "index.html"
	}
	file, err := staticUI.Open(name)
	if err != nil {
		if path.Ext(name) != "" {
			http.NotFound(w, r)
			return
		}
		name = "index.html"
		serveName = "index.html"
		file, err = staticUI.Open(name)
		if err != nil {
			http.Error(w, "WebUI assets are unavailable", http.StatusInternalServerError)
			return
		}
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}
	contentType := mime.TypeByExtension(path.Ext(name))
	if requestedName == "app.js" {
		contentType = "text/javascript; charset=utf-8"
	} else if requestedName == "styles.css" {
		contentType = "text/css; charset=utf-8"
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	w.Header().Set("Content-Type", contentType)
	if compressed {
		w.Header().Add("Vary", "Accept-Encoding")
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
	content, err := io.ReadAll(file)
	if err != nil {
		http.Error(w, "Could not read WebUI asset", http.StatusInternalServerError)
		return
	}
	if compressed && acceptsGzip(r.Header.Get("Accept-Encoding")) {
		w.Header().Set("Content-Encoding", "gzip")
	} else if compressed {
		reader, err := gzip.NewReader(bytes.NewReader(content))
		if err != nil {
			http.Error(w, "Embedded WebUI asset is invalid", http.StatusInternalServerError)
			return
		}
		content, err = io.ReadAll(reader)
		closeErr := reader.Close()
		if err != nil || closeErr != nil {
			http.Error(w, "Could not decompress WebUI asset", http.StatusInternalServerError)
			return
		}
	}
	http.ServeContent(w, r, path.Base(serveName), info.ModTime(), bytes.NewReader(content))
}

// acceptsGzip reports whether the request allows gzip content. An explicit
// gzip preference takes precedence over a wildcard content-coding preference.
func acceptsGzip(header string) bool {
	wildcardAllowed := false
	wildcardSeen := false
	for _, token := range strings.Split(header, ",") {
		parts := strings.Split(token, ";")
		encoding := strings.TrimSpace(parts[0])
		if !strings.EqualFold(encoding, "gzip") && encoding != "*" {
			continue
		}
		quality := 1.0
		for _, parameter := range parts[1:] {
			parameter = strings.TrimSpace(parameter)
			if strings.HasPrefix(strings.ToLower(parameter), "q=") {
				parsed, err := strconv.ParseFloat(strings.TrimSpace(parameter[2:]), 64)
				if err != nil || parsed < 0 || parsed > 1 {
					quality = 0
				} else {
					quality = parsed
				}
			}
		}
		if strings.EqualFold(encoding, "gzip") {
			return quality > 0
		}
		wildcardSeen = true
		wildcardAllowed = quality > 0
	}
	return wildcardSeen && wildcardAllowed
}