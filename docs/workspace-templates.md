# Workspace templates

Workspace templates are intended for regular terminal workspaces. They preserve the workspace name, icon, color, tab labels, commands, and split layout. Choose the destination directory when creating a workspace from a template.

Templates must not contain credentials, environment variables, account or connection identifiers, or local directory paths. A command may still contain private project details, so review every command before creating a workspace. Imported commands must never start until the user has reviewed and confirmed them.

If a workspace uses fields the template format cannot represent, show those fields in the preview as unsupported and let the user edit supported values before saving. Keep portable JSON exports credential-free and scrub common inline credentials again when importing.
