# Search file contents

In a Files tab, choose **Search contents** to search text files under the current Files root. Enter text to find, then optionally set a filename glob such as `*.ts`. Turn on **Regex** to treat the query as a regular expression, or **Match case** for case-sensitive matching.

Results are grouped by file and show the matching line. Select a result to open the file in the editor at that line. Search uses ripgrep, skips binary files and common generated directories, and shows up to 500 matches.

Use the **Search contents** button beside Find file in the Files toolbar (Browser, Commander, or Editor layout). This is available in local, non-isolated desktop workspaces with `rg` on PATH. It searches the workspace root even when a subfolder is open.
