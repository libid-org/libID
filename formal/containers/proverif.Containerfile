# Installs exact ProVerif 2.05 via opam and asserts exact version equality at build time.
FROM docker.io/ocaml/opam:alpine-ocaml-4.14
RUN opam install -y proverif.2.05 \
 && test "$(opam exec -- proverif -help | awk 'NR==1{sub(/\.$/, "", $2); print $2}')" = "2.05" \
 && opam clean -a -c -s --logs
ENTRYPOINT ["opam", "exec", "--", "proverif"]
