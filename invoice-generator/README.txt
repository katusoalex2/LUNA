LUNA DYNAMICS – INVOICE GENERATOR
=================================

Start:   double-click "Open Invoice Generator.bat"  (or open index.html in Chrome/Edge)

Making an invoice
  1. Fill in the client, sale details and line items on the left. The preview on the right
     updates as you type, and totals + the 15% admin/tax line are calculated automatically.
  2. Click "Download PDF", then choose "Save as PDF" in the print window.
     The file name is pre-filled as  <invoice no> - <client name>.pdf
     (In the print window: Margins = None/Default, and keep "Background graphics" ticked.)
  3. The invoice is saved to History automatically.

Handy features
  - Invoice numbers auto-increment per month: INV-2026-12-001, -002, ...
  - Clients are remembered: start typing a name and pick it to fill in the address/country/tax ID.
  - History → Open (edit/re-print), Duplicate (same client & items, new number), Delete.
  - History → Export history (CSV) for accounting.
  - Company settings: company details, bank details, admin/tax rate, and the page-2 terms.

IMPORTANT – your data
  Everything is saved inside the browser on this computer (not in this folder).
  Use History → "Back up all data" now and then, and "Restore backup" to move to another
  computer or browser. Clearing the browser's site data would erase the history.

ON THE WEBSITE (WordPress)
  Install:  WordPress dashboard → Plugins → Add New → Upload Plugin →
            choose luna-invoice-generator.zip → Install → Activate.
  Button:   edit any page with Elementor, drag a "Shortcode" widget where you want it, paste
               [luna_invoice_button]
            options:  [luna_invoice_button label="New invoice" align="center" new_tab="yes" show_login="no"]
  Who sees it: only logged-in Administrators and Editors. Public visitors see no button, and
            the generator address (your-site/?luna-invoice=1) asks for a login.
            To allow another role, use a role-editor plugin and tick "luna_create_invoices".
  Also:     an "Invoices" item in the dashboard menu, and "+ New → Invoice" in the top admin bar.
  Updating: after changing index.html / styles.css / app.js, run build-wordpress-plugin.ps1
            (right-click → Run with PowerShell) and upload the new zip (WordPress offers "Replace").

Files
  index.html, styles.css, app.js   the app
  assets/logo.png                  logo taken from the original Excel template
  wordpress-plugin/                plugin source (its app/ folder is filled in by the build script)
  build-wordpress-plugin.ps1       builds luna-invoice-generator.zip
  luna-invoice-generator.zip       the plugin to upload to WordPress
