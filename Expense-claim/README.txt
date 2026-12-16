LUNA DYNAMICS – EXPENSE CLAIM GENERATOR
=======================================

Start:   double-click "Open Expense Claim Generator.bat"  (or open index.html in Chrome/Edge)

Making a claim
  1. Fill in the claimant, claim details and each expense (date, category, description,
     receipt no., qty x unit cost). Long receipt numbers shrink/wrap to fit their cell.
  2. "Attach receipt" on each expense: photos (JPG/PNG) or PDFs. They print on page 2 onwards,
     one receipt page per sheet, labelled with the expense they belong to.
  3. Fill in the Approval route: approver name + email; Accounts defaults to Luna Dynamics
     Accounts / info.lunadynamics@gmail.com (change in Company settings).
  4. "Sign & submit for approval": pick a scanned/photographed signature – the paper
     background is removed automatically (slider to fine-tune). The claim then locks.
  5. Approver: "Approve & sign" (or "Return for changes" with a reason).
  6. Accounts: enter the payment / M-Pesa reference and "Sign & save payment".
  "Download PDF" at any time gives the claim with all signatures + receipts.

On this computer (local mode)
  - Data is stored in this browser only. Emails cannot be sent from a plain file, so at each
    step your mail app opens a ready-written email – just press send.
  - Everyone signs on the same computer. Use History -> "Back up all data" regularly.

ON THE WEBSITE (WordPress) – fully automatic
  Install:  run build-wordpress-plugin.ps1 (right-click -> Run with PowerShell), then
            WordPress -> Plugins -> Add New -> Upload Plugin -> luna-expense-claims.zip -> Activate.
  Button:   Elementor "Shortcode" widget:  [luna_expense_button]   (staff only; public sees nothing)
  Also:     "Expense claims" in the dashboard menu, and "+ New -> Expense claim" in the admin bar.
  Who:      Administrators + Editors can create claims. Administrators are "accounts"
            (see all claims, can confirm payment, change Company settings).
  Flow:     submit -> approver is EMAILED a private link: they open it, see the claim and
            receipts, and approve with their uploaded signature – no WordPress account needed.
            approve -> accounts is emailed a link (claimant gets a copy).
            accounts signs + saves -> payment summary emailed to claimant, approver and
            info.lunadynamics@gmail.com. Returned claims email the claimant with the reason.
  Emails:   install "WP Mail SMTP" (or similar) and connect it to the Luna Gmail / domain mail,
            otherwise many hosts' emails land in spam or are not sent.
  Storage:  claims, receipts and signatures are stored privately in the WordPress database.
            Very large claims (lots of multi-page PDFs) may need the host's upload limit
            (post_max_size) raised to ~32 MB.

Files
  index.html, styles.css, app.js     the app (same files run locally and on the website)
  assets/logo.png, assets/vendor/    logo, PDF.js (reads PDF receipts; Apache-2.0, Mozilla)
  wordpress-plugin/                  plugin source (app/ is filled in by the build script)
  build-wordpress-plugin.ps1         builds luna-expense-claims.zip
