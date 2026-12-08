<?php
/**
 * Plugin Name: Luna Invoice Generator
 * Description: Staff-only invoice generator. Adds the [luna_invoice_button] shortcode (for an Elementor Shortcode widget), an "Invoices" item in the dashboard menu, and a "New invoice" link in the admin bar.
 * Version: 1.0.0
 * Requires at least: 5.8
 * Requires PHP: 7.4
 * Author: Luna Dynamics
 * License: GPL-2.0-or-later
 * Text Domain: luna-invoice-generator
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'LUNA_INVOICE_VERSION', '1.0.0' );
define( 'LUNA_INVOICE_CAP', 'luna_create_invoices' );
define( 'LUNA_INVOICE_APP_DIR', plugin_dir_path( __FILE__ ) . 'app/' );

/*
 * ---------------------------------------------------------------------------
 * Who may use it
 * ---------------------------------------------------------------------------
 * Administrators and Editors get the "luna_create_invoices" capability when the
 * plugin is activated. To give it to another role, use a role-editor plugin
 * (e.g. "User Role Editor") and tick luna_create_invoices.
 */
function luna_invoice_activate() {
	foreach ( array( 'administrator', 'editor' ) as $role_name ) {
		$role = get_role( $role_name );
		if ( $role ) {
			$role->add_cap( LUNA_INVOICE_CAP );
		}
	}
}
register_activation_hook( __FILE__, 'luna_invoice_activate' );

function luna_invoice_deactivate() {
	foreach ( wp_roles()->role_objects as $role ) {
		$role->remove_cap( LUNA_INVOICE_CAP );
	}
}
register_deactivation_hook( __FILE__, 'luna_invoice_deactivate' );

function luna_invoice_user_can() {
	return is_user_logged_in() && current_user_can( LUNA_INVOICE_CAP );
}

/** The private address of the generator: https://your-site/?luna-invoice=1 */
function luna_invoice_url() {
	return add_query_arg( 'luna-invoice', '1', home_url( '/' ) );
}

/*
 * ---------------------------------------------------------------------------
 * The generator page itself
 * ---------------------------------------------------------------------------
 * Served only to logged-in users with the capability. Visitors who are not
 * logged in are sent to the WordPress login screen; everyone else gets a 403.
 * The app's CSS, JS and logo are inlined here, and the app/ folder is blocked
 * from direct download by app/.htaccess.
 */
function luna_invoice_serve_page() {
	if ( ! isset( $_GET['luna-invoice'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
		return;
	}

	if ( ! is_user_logged_in() ) {
		auth_redirect(); // Sends the visitor to wp-login.php and back here afterwards; exits.
	}

	if ( ! current_user_can( LUNA_INVOICE_CAP ) ) {
		wp_die(
			esc_html__( 'Your account is not allowed to create invoices. Ask an administrator for access.', 'luna-invoice-generator' ),
			esc_html__( 'Not allowed', 'luna-invoice-generator' ),
			array( 'response' => 403 )
		);
	}

	$html = luna_invoice_render_app();
	if ( '' === $html ) {
		wp_die( esc_html__( 'The invoice generator files are missing from the plugin folder. Reinstall the plugin.', 'luna-invoice-generator' ) );
	}

	nocache_headers();
	header( 'Content-Type: text/html; charset=utf-8' );
	header( 'X-Robots-Tag: noindex, nofollow' );
	header( 'X-Frame-Options: SAMEORIGIN' );
	header( 'Referrer-Policy: same-origin' );
	echo $html; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- the plugin's own static app files.
	exit;
}
add_action( 'template_redirect', 'luna_invoice_serve_page', 0 );

function luna_invoice_read( $file ) {
	$path = LUNA_INVOICE_APP_DIR . $file;
	return is_readable( $path ) ? (string) file_get_contents( $path ) : ''; // phpcs:ignore WordPress.WP_Filesystem
}

function luna_invoice_render_app() {
	$html = luna_invoice_read( 'index.html' );
	$css  = luna_invoice_read( 'styles.css' );
	$js   = luna_invoice_read( 'app.js' );
	$png  = luna_invoice_read( 'assets/logo.png' );
	if ( '' === $html || '' === $css || '' === $js ) {
		return '';
	}

	$logo = 'data:image/png;base64,' . base64_encode( $png ); // phpcs:ignore WordPress.PHP.DiscouragedPHPFunctions

	$js   = str_replace( 'assets/logo.png', $logo, $js );
	$html = str_replace( 'assets/logo.png', $logo, $html );
	$html = str_replace( '<link rel="stylesheet" href="styles.css">', '<style>' . $css . '</style>', $html );
	$html = str_replace( '<script src="app.js"></script>', '<script>' . $js . '</script>', $html );

	// A way back to the website from the generator's toolbar.
	$back = '<a class="btnlink" href="' . esc_url( admin_url() ) . '">&larr; Dashboard</a>';
	$html = str_replace( '<div class="actions">', '<div class="actions">' . $back, $html );

	return $html;
}

/*
 * ---------------------------------------------------------------------------
 * The button: [luna_invoice_button]
 * ---------------------------------------------------------------------------
 * Put it in an Elementor "Shortcode" widget anywhere on the site.
 * It shows ONLY for logged-in staff with access; the public sees nothing.
 *
 * Options:
 *   label="Create invoice"   button text
 *   new_tab="yes"            open in a new tab (yes/no)
 *   show_login="no"          "yes" shows a "Staff login" link to logged-out visitors
 *   align="left"             left / center / right
 */
function luna_invoice_button_shortcode( $atts ) {
	$a = shortcode_atts(
		array(
			'label'      => 'Create invoice',
			'new_tab'    => 'yes',
			'show_login' => 'no',
			'align'      => 'left',
		),
		$atts,
		'luna_invoice_button'
	);

	$align = in_array( $a['align'], array( 'left', 'center', 'right' ), true ) ? $a['align'] : 'left';
	$wrap  = '<div class="luna-invoice-wrap" style="text-align:' . esc_attr( $align ) . '">%s</div>';

	if ( ! luna_invoice_user_can() ) {
		if ( 'yes' === $a['show_login'] && ! is_user_logged_in() ) {
			$link = '<a class="luna-invoice-login" href="' . esc_url( wp_login_url( luna_invoice_url() ) ) . '">'
				. esc_html__( 'Staff login', 'luna-invoice-generator' ) . '</a>';
			return luna_invoice_button_style() . sprintf( $wrap, $link );
		}
		return '';
	}

	$target = ( 'yes' === $a['new_tab'] ) ? ' target="_blank" rel="noopener"' : '';
	$button = '<a class="luna-invoice-btn" href="' . esc_url( luna_invoice_url() ) . '"' . $target . '>'
		. esc_html( $a['label'] ) . '</a>';

	return luna_invoice_button_style() . sprintf( $wrap, $button );
}
add_shortcode( 'luna_invoice_button', 'luna_invoice_button_shortcode' );

function luna_invoice_button_style() {
	static $printed = false;
	if ( $printed ) {
		return '';
	}
	$printed = true;
	return '<style>
.luna-invoice-btn{display:inline-block;background:#1f3f8f;color:#fff!important;text-decoration:none!important;font-weight:600;padding:12px 22px;border-radius:6px;line-height:1.2;transition:background .15s}
.luna-invoice-btn:hover,.luna-invoice-btn:focus{background:#660000;color:#fff!important}
.luna-invoice-login{font-size:.9em;opacity:.8}
</style>';
}

/*
 * ---------------------------------------------------------------------------
 * Dashboard menu item and admin-bar link (staff only)
 * ---------------------------------------------------------------------------
 */
function luna_invoice_admin_menu() {
	add_menu_page(
		__( 'Invoices', 'luna-invoice-generator' ),
		__( 'Invoices', 'luna-invoice-generator' ),
		LUNA_INVOICE_CAP,
		'luna-invoices',
		'luna_invoice_admin_page',
		'dashicons-media-spreadsheet',
		26
	);
}
add_action( 'admin_menu', 'luna_invoice_admin_menu' );

function luna_invoice_admin_page() {
	?>
	<div class="wrap">
		<h1><?php esc_html_e( 'Luna invoice generator', 'luna-invoice-generator' ); ?></h1>
		<p><a class="button button-primary button-hero" href="<?php echo esc_url( luna_invoice_url() ); ?>" target="_blank" rel="noopener"><?php esc_html_e( 'Open invoice generator', 'luna-invoice-generator' ); ?></a></p>
		<h2><?php esc_html_e( 'Add a button to any page', 'luna-invoice-generator' ); ?></h2>
		<p><?php esc_html_e( 'In Elementor, drag a "Shortcode" widget where you want the button and paste:', 'luna-invoice-generator' ); ?></p>
		<p><code>[luna_invoice_button]</code> &nbsp; <?php esc_html_e( 'or, for example:', 'luna-invoice-generator' ); ?> &nbsp; <code>[luna_invoice_button label="New invoice" align="center"]</code></p>
		<p><?php esc_html_e( 'The button is only shown to logged-in staff who are allowed to create invoices. Public visitors see nothing.', 'luna-invoice-generator' ); ?></p>
		<p><?php esc_html_e( 'Invoice history, saved clients and settings are stored in each staff member’s own browser. Use History → “Back up all data” in the generator to keep a copy or move it to another computer.', 'luna-invoice-generator' ); ?></p>
	</div>
	<?php
}

function luna_invoice_admin_bar( $bar ) {
	if ( ! luna_invoice_user_can() ) {
		return;
	}
	$bar->add_node(
		array(
			'id'     => 'luna-new-invoice',
			'parent' => 'new-content',
			'title'  => __( 'Invoice', 'luna-invoice-generator' ),
			'href'   => luna_invoice_url(),
			'meta'   => array( 'target' => '_blank' ),
		)
	);
}
add_action( 'admin_bar_menu', 'luna_invoice_admin_bar', 80 );
