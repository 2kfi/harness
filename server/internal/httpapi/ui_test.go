package httpapi

import (
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestUIHandlerServesEmbeddedSPAAndAssets(t *testing.T) {
	s := &Server{}
	cases := []struct {
		name         string
		path         string
		wantStatus   int
		wantType     string
		wantBody     string
		wantEncoding string
	}{
		{name: "root", path: "/ui/", wantStatus: http.StatusOK, wantType: "text/html; charset=utf-8", wantBody: "Harness Server"},
		{name: "client route", path: "/ui/fleet", wantStatus: http.StatusOK, wantType: "text/html; charset=utf-8", wantBody: "/ui/app.js"},
		{name: "javascript asset without compression", path: "/ui/app.js", wantStatus: http.StatusOK, wantType: "text/javascript; charset=utf-8", wantBody: "Worker registry"},
		{name: "javascript asset with compression", path: "/ui/app.js", wantStatus: http.StatusOK, wantType: "text/javascript; charset=utf-8", wantBody: "Worker registry", wantEncoding: "gzip"},
		{name: "stylesheet asset without compression", path: "/ui/styles.css", wantStatus: http.StatusOK, wantType: "text/css; charset=utf-8", wantBody: ".sidebar"},
		{name: "stylesheet asset with compression", path: "/ui/styles.css", wantStatus: http.StatusOK, wantType: "text/css; charset=utf-8", wantBody: ".sidebar", wantEncoding: "gzip"},
		{name: "missing asset", path: "/ui/missing.js", wantStatus: http.StatusNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			request := httptest.NewRequest(http.MethodGet, tc.path, nil)
			if tc.wantEncoding != "" {
				request.Header.Set("Accept-Encoding", "gzip")
			}
			s.uiHandler(recorder, request)
			if recorder.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d", recorder.Code, tc.wantStatus)
			}
			if tc.wantType != "" && recorder.Header().Get("Content-Type") != tc.wantType {
				t.Fatalf("Content-Type = %q, want %q", recorder.Header().Get("Content-Type"), tc.wantType)
			}
			body := recorder.Body.Bytes()
			if tc.wantEncoding != "" {
				if recorder.Header().Get("Content-Encoding") != tc.wantEncoding {
					t.Fatalf("Content-Encoding = %q, want %q", recorder.Header().Get("Content-Encoding"), tc.wantEncoding)
				}
				reader, err := gzip.NewReader(strings.NewReader(string(body)))
				if err != nil {
					t.Fatalf("open gzip asset: %v", err)
				}
				defer reader.Close()
				decoded, err := io.ReadAll(reader)
				if err != nil {
					t.Fatalf("decode gzip asset: %v", err)
				}
				body = decoded
			}
			if tc.wantBody != "" && !strings.Contains(string(body), tc.wantBody) {
				t.Fatalf("body does not contain %q", tc.wantBody)
			}
			if tc.wantStatus == http.StatusOK && strings.HasSuffix(tc.path, ".js") && recorder.Header().Get("Content-Encoding") != tc.wantEncoding {
				t.Fatalf("Content-Encoding = %q, want %q", recorder.Header().Get("Content-Encoding"), tc.wantEncoding)
			}
			if tc.wantStatus == http.StatusOK && strings.HasSuffix(tc.path, ".css") && recorder.Header().Get("Content-Encoding") != tc.wantEncoding {
				t.Fatalf("Content-Encoding = %q, want %q", recorder.Header().Get("Content-Encoding"), tc.wantEncoding)
			}
			if tc.wantStatus == http.StatusOK && recorder.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatal("security response header X-Content-Type-Options is missing")
			}
			if tc.wantEncoding != "" && !strings.Contains(recorder.Header().Get("Vary"), "Accept-Encoding") {
				t.Fatal("compressed response must vary on Accept-Encoding")
			}
			if tc.wantStatus == http.StatusOK && recorder.Header().Get("Content-Security-Policy") == "" {
				t.Fatal("Content-Security-Policy is missing")
			}
		})
	}
}

func TestUIHandlerRejectsMutationMethods(t *testing.T) {
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/ui/", nil)
	(&Server{}).uiHandler(recorder, request)
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusMethodNotAllowed)
	}
	if recorder.Header().Get("Allow") != "GET, HEAD" {
		t.Fatalf("Allow = %q", recorder.Header().Get("Allow"))
	}
}

func TestUIHandlerSupportsHeadAndSPAFallback(t *testing.T) {
	s := &Server{}

	head := httptest.NewRecorder()
	s.uiHandler(head, httptest.NewRequest(http.MethodHead, "/ui/", nil))
	if head.Code != http.StatusOK {
		t.Fatalf("HEAD status = %d, want %d", head.Code, http.StatusOK)
	}
	if head.Body.Len() != 0 {
		t.Fatalf("HEAD response body length = %d, want 0", head.Body.Len())
	}

	fallback := httptest.NewRecorder()
	s.uiHandler(fallback, httptest.NewRequest(http.MethodGet, "/ui/agents/example", nil))
	if fallback.Code != http.StatusOK {
		t.Fatalf("SPA fallback status = %d, want %d", fallback.Code, http.StatusOK)
	}
	if !strings.Contains(fallback.Body.String(), "/ui/app.js") {
		t.Fatal("SPA fallback did not serve index.html")
	}
}

func TestAcceptsGzipQualityNegotiation(t *testing.T) {
	cases := []struct {
		header string
		want   bool
	}{
		{header: "gzip", want: true},
		{header: "br, gzip;q=0.5", want: true},
		{header: "gzip;q=0", want: false},
		{header: "gzip;q=0, *;q=1", want: false},
		{header: "br, *;q=0.8", want: true},
		{header: "*;q=0", want: false},
		{header: "br", want: false},
	}
	for _, tc := range cases {
		t.Run(tc.header, func(t *testing.T) {
			if got := acceptsGzip(tc.header); got != tc.want {
				t.Fatalf("acceptsGzip(%q) = %v, want %v", tc.header, got, tc.want)
			}
		})
	}
}