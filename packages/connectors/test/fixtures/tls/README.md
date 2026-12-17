# TLS fixtures (test only)

A throwaway CA (`ca.crt`; its key was deleted after signing) and a certificate for `api.internal`
(`api.internal.crt`, `api.internal.key`) for M17's REST-over-SSH tests: an HTTPS server behind the test SSH server,
trusted in that test file only through `tls.setDefaultCACertificates`. Made on 2026-10-22 with `openssl`, valid for
20 years.

`ftps.test.crt` / `ftps.test.key`: a self-signed certificate (its own CA) for `ftps.test`, `127.0.0.1` and `::1`, for
the FTPS tests in `code-ftp.test.ts` (trusted there only, through `tls.setDefaultCACertificates`). Made on 2026-12-17
with `openssl`, valid for 20 years.
