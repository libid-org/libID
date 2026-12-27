# Pinned base image digest; asserts exact Tamarin Prover 1.12.0 at build time.
FROM docker.io/library/archlinux@sha256:ff915a70e9b20e35d4bd0b596df4d5955ad252c3df03b9fcc8f71890ea5ae334
RUN pacman -Syu --noconfirm tamarin-prover \
 && test "$(tamarin-prover --version | awk '/^tamarin-prover /{gsub(/,/, "", $2); print $2; exit}')" = "1.12.0" \
 && pacman -Scc --noconfirm
ENV MAUDE_LIB=/usr/share/maude
ENTRYPOINT ["tamarin-prover"]
