# The Wingpost image: the --aot binary and the C library it links, nothing else (no shell, no
# package manager, no system time zones or certificates: Bun carries its own). Runs as non-root.
# Build the binary first (bun run build:aot), then: docker build -t wingpost:dev .

# The target platform's C library. Only copied from, never run.
FROM gcr.io/distroless/base-nossl-debian12:nonroot@sha256:be40c00dfabd86576d92666e87e406714d5618342de1a0c213ad232de255172e AS libc

# Picks the files the binary needs (see `ldd dist/wingpost`) and an empty /data owned by the
# non-root user, so a new volume is writable. It runs on the build machine, so an arm64 image
# builds on x64 without emulation.
FROM --platform=$BUILDPLATFORM gcr.io/distroless/base-nossl-debian12:debug@sha256:51c3587676d971b6744b1ac93bc7f64c6604e14b70ed87d1f353a6c060407e8a AS pick
COPY --from=libc / /libc/
SHELL ["/busybox/sh", "-eu", "-c"]
RUN cd /libc && \
    { ls -d lib/*-linux-gnu/ld-linux-* lib/*-linux-gnu/libc.so.6 lib/*-linux-gnu/libm.so.6 \
      lib/*-linux-gnu/libpthread.so.0 lib/*-linux-gnu/libdl.so.2 lib64 lib/ld-linux-* \
      etc/passwd etc/group etc/nsswitch.conf 2>/dev/null || true; } > /files && \
    mkdir /out && tar -cf - $(cat /files) | tar -xf - -C /out && \
    mkdir -p /out/data /out/tmp && chown 65532:65532 /out/data && chmod 1777 /out/tmp

FROM scratch
COPY --from=pick /out /
COPY --chmod=755 dist/wingpost /usr/local/bin/wingpost
USER 65532:65532
# The default data folder is ./data, so commands run here use /data.
WORKDIR /
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s CMD ["wingpost", "health"]
ENTRYPOINT ["wingpost"]
CMD ["serve"]
