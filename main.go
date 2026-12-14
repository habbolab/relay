package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"maps"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"
)

type config struct {
	Listen  string            `json:"listen"`
	Origins []string          `json:"origins"`
	Targets map[string]target `json:"targets"`
}

type target struct {
	URL     string            `json:"url"`
	Headers map[string]string `json:"headers"`
}

var schemes = map[string]string{"ws": "http", "wss": "https", "http": "http", "https": "https"}

func main() {
	path := flag.String("config", "relay.json", "config file")
	flag.Parse()

	c, err := load(*path)
	if err != nil {
		log.Fatal(err)
	}
	handler, err := routes(c)
	if err != nil {
		log.Fatalf("%s: %v", *path, err)
	}

	server := &http.Server{Addr: c.Listen, Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	log.Printf("relay listening on %s for %s", c.Listen, strings.Join(slices.Sorted(maps.Keys(c.Targets)), ", "))
	log.Fatal(server.ListenAndServe())
}

func load(path string) (config, error) {
	c := config{Listen: "127.0.0.1:8080"}
	file, err := os.Open(path)
	if err != nil {
		return c, err
	}
	defer file.Close()
	decoder := json.NewDecoder(file)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&c); err != nil {
		return c, fmt.Errorf("%s: %w", path, err)
	}
	return c, nil
}

func routes(c config) (http.Handler, error) {
	if len(c.Targets) == 0 {
		return nil, errors.New("no targets")
	}
	mux := http.NewServeMux()
	for name, t := range c.Targets {
		if name == "" || strings.ContainsAny(name, "/{} ") {
			return nil, fmt.Errorf("target %q: use a plain name", name)
		}
		to, err := url.Parse(t.URL)
		if err != nil {
			return nil, fmt.Errorf("target %s: %w", name, err)
		}
		scheme, ok := schemes[to.Scheme]
		if !ok || to.Host == "" {
			return nil, fmt.Errorf("target %s: %q is not a ws, wss, http or https address", name, t.URL)
		}
		to.Scheme = scheme
		mux.Handle("/"+name+"/", http.StripPrefix("/"+name, forward(to, t.Headers)))
	}
	return allow(c.Origins, mux), nil
}

func forward(to *url.URL, headers map[string]string) http.Handler {
	return &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) {
		r.SetURL(to)
		for name, value := range headers {
			r.Out.Header.Set(name, value)
		}
	}}
}

func allow(origins []string, next http.Handler) http.Handler {
	if len(origins) == 0 {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !slices.Contains(origins, r.Header.Get("Origin")) {
			http.Error(w, "origin not allowed", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}
