# The Wingpost image: the --aot binary and the C library it links, nothing else (no shell, no
# package manager, no system time zones or certificates: Bun carries its own). Runs as non-root.
# Build the binary first (bun run build), then: docker build -t wingpost:dev .

# The target platform's C library. Only copied from, never run.
FROM gcr.io/distroless/base-nossl-debian13:nonroot@sha256:a6d287ece9070d33e24682f426e24c95f3ee30ca5a5ffc0826d6be87aba0441b AS libc

# Picks the files the binary needs (see `ldd dist/wingpost`) and an empty /data owned by the
# non-root user, so a new volume is writable. It runs on the build machine, so an arm64 image
# builds on x64 without emulation.
FROM --platform=$BUILDPLATFORM gcr.io/distroless/base-nossl-debian13:debug@sha256:d0b92a0ed3f5cd6430fbf5405097b6973a043af058a30ff18461d8977022d14d AS pick
COPY --from=libc / /libc/
SHELL ["/busybox/sh", "-eu", "-c"]
RUN cd /libc && \
    { ls -d lib lib64 usr/lib/*-linux-gnu/ld-linux-* usr/lib/*-linux-gnu/libc.so.6 \
      usr/lib/*-linux-gnu/libm.so.6 usr/lib/*-linux-gnu/libpthread.so.0 \
      usr/lib/*-linux-gnu/libdl.so.2 usr/lib64/ld-linux-* usr/lib/ld-linux-* \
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
