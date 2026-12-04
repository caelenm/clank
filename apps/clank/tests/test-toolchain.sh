#!/usr/bin/env bash
# The preinstalled toolchain works as uid 1000 with internet off: each language builds or runs
# something small, and packages installed at run time land in /opt/packages.
#   apps/clank/tests/test-toolchain.sh            (needs dev/test-stack.sh up)
set -u
SERVER=${SERVER:-caelen-clank_server_1}
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
run() { docker exec -w /tmp "$SERVER" bash -lc "$1" 2>&1; }
check() {
  local what=$1 cmd=$2 out
  if out=$(run "$cmd"); then pass "$what: $(echo "$out" | tail -1 | cut -c1-70)"; else fail "$what: $(echo "$out" | tail -3 | tr '\n' ' ' | cut -c1-200)"; fi
}

echo "1. Versions"
for t in "git --version" "rg --version | head -1" "cc --version | head -1" "pkg-config --modversion openssl" "jq --version" \
         "python3 --version" "uv --version" "ruff --version" \
         "rustc --version" "cargo --version" "rustfmt --version" "cargo clippy --version" \
         "go version" "node --version" "npm --version" "tsc --version" "prettier --version" \
         "pdflatex --version | head -1" "latexmk -v | grep -m1 Version"; do
  check "${t%% *}" "$t"
done

echo "2. Builds, offline"
docker exec "$SERVER" rm -rf /tmp/tc
docker exec -i "$SERVER" bash -c 'mkdir -p /tmp/tc && cat > /tmp/tc/s.c' <<'C'
#include <openssl/sha.h>
#include <stdio.h>
int main(void) { unsigned char d[32]; SHA256((const unsigned char *)"x", 1, d); printf("sha256 starts %02x\n", d[0]); return 0; }
C
check "C with OpenSSL" 'cd /tmp/tc && cc s.c $(pkg-config --cflags --libs libcrypto) -o s && ./s'
check "Python venv (uv)" 'cd /tmp/tc && uv venv -q v && v/bin/python -c "import sys; print(sys.prefix)"'
check "pip in a venv" 'cd /tmp/tc && python3 -m venv pv && pv/bin/pip --version'
check "ruff" 'cd /tmp/tc && printf "import os\n" > r.py && ! ruff check -q r.py >/dev/null && echo "ruff flags the unused import"'
check "Rust (cargo build, rustfmt, clippy)" 'cd /tmp/tc && cargo new -q hello && cd hello && cargo fmt --check && cargo clippy -q --offline && cargo run -q --offline'
check "Go (GOTOOLCHAIN=local)" 'cd /tmp/tc && mkdir g && cd g && printf "package main\nimport \"fmt\"\nfunc main(){fmt.Println(\"go ok\")}\n" > m.go && go mod init g >/dev/null 2>&1 && test "$(go env GOTOOLCHAIN)" = local && go run .'
check "TypeScript" 'cd /tmp/tc && printf "const n: number = 2\nconsole.log(n * 21)\n" > t.ts && tsc --outDir out t.ts && node out/t.js'
check "prettier" 'cd /tmp/tc && printf "<p>hi</p>\n" > i.html && prettier --check i.html'
check "LaTeX (latexmk)" 'cd /tmp/tc && printf "\\\\documentclass{article}\\\\usepackage{amsmath}\\\\begin{document}\$e^{i\\\\pi}+1=0\$\\\\end{document}\n" > d.tex && latexmk -pdf -quiet d.tex >/dev/null && ls -s d.pdf'

if run "kpsewhich biblatex.sty" >/dev/null; then
  echo "2b. Full LaTeX set (TEX_EXTRA=true)"
  docker exec -i "$SERVER" bash -c 'cat > /tmp/tc/refs.bib && printf "%s\n" "\\documentclass{report}" "\\usepackage{siunitx}" "\\usepackage{algorithm2e}" "\\usepackage[backend=biber]{biblatex}" "\\addbibresource{refs.bib}" "\\begin{document}" "\\SI{3}{\\metre}, as in \\cite{knuth}." "\\printbibliography" "\\end{document}" > /tmp/tc/thesis.tex' <<'BIB'
@book{knuth, author = {Donald E. Knuth}, title = {The TeXbook}, year = {1984}, publisher = {Addison-Wesley}}
BIB
  check "biblatex + biber, siunitx, algorithm2e" 'cd /tmp/tc && latexmk -pdf -quiet thesis.tex >/dev/null 2>&1 && grep -q Knuth thesis.bbl && ls -s thesis.pdf'
fi

echo "3. Run-time installs go to /opt/packages"
check "uv tool dir" 'test "$UV_TOOL_BIN_DIR" = /opt/packages/uv/bin && echo ok'
check "cargo home" 'test "$(cargo --version >/dev/null; echo $CARGO_HOME)" = /opt/packages/cargo && echo ok'
check "GOPATH" 'test "$(go env GOPATH)" = /opt/packages/go && echo ok'
check "npm prefix" 'test "$(npm config get prefix)" = /opt/packages/npm && echo ok'
check "toolchain is read-only" '! touch /opt/rust/rustup/x 2>/dev/null && ! touch /usr/local/go/x 2>/dev/null && echo ok'

echo
if [ "$failures" = 0 ]; then echo "All toolchain checks passed."; else echo "$failures check(s) failed."; fi
exit $((failures > 0))
