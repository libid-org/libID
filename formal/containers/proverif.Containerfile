# Pinned base image digest; installs exact ProVerif 2.05 via opam and asserts version equality.
FROM docker.io/ocaml/opam@sha256:9954ad01715d453c308509d656f95820bcfa8972ebfb630128396267cee6f84d
RUN opam install -y proverif.2.05 \
 && test "$(opam exec -- proverif -help | awk 'NR==1{sub(/\.$/, "", $2); print $2}')" = "2.05" \
 && opam clean -a -c -s --logs
ENTRYPOINT ["opam", "exec", "--", "proverif"]
