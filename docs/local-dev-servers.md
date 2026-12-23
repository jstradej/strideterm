# Local dev servers

The desktop sidebar shows a workspace and terminal title when a local terminal prints an HTTP or HTTPS loopback URL with a port. Click the port to open that origin in the built-in Browser. Paths, credentials, and query parameters are omitted. A port-in-use message displays a warning for 30 seconds.

StrideTerm checks only announced ports using local loopback TCP connections. A stopped listener disappears on refresh. The title identifies the tab that printed the address. It does not prove which process owns the port. Remote viewers, SSH, WSL and isolated sessions are excluded.
