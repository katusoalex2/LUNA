<?php
/**
 * Plugin Name: Luna Expense Claims
 * Description: Staff expense claims with receipts, uploaded signatures and an emailed approval → payment workflow. Adds the [luna_expense_button] shortcode, an "Expense claims" dashboard menu and a "New → Expense claim" admin-bar link.
 * Version: 1.0.0
 * Requires at least: 5.8
 * Requires PHP: 7.4
 * Author: Luna Dynamics
 * License: GPL-2.0-or-later
 * Text Domain: luna-expense-claims
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'LUNA_EXP_VERSION', '1.0.0' );
define( 'LUNA_EXP_CAP', 'luna_expense_claims' );     // may create claims (admins + editors)
define( 'LUNA_EXP_PAY_CAP', 'luna_pay_expenses' );   // accounts: sees all claims, can confirm payment (admins)
define( 'LUNA_EXP_APP_DIR', plugin_dir_path( __FILE__ ) . 'app/' );
define( 'LUNA_EXP_CPT', 'luna_exp_claim' );

/* ---------------------------------------------------------------------------
 * Roles, storage
 * ------------------------------------------------------------------------- */
function luna_exp_activate() {
	foreach ( array( 'administrator', 'editor' ) as $r ) {
		$role = get_role( $r );
		if ( $role ) {
			$role->add_cap( LUNA_EXP_CAP );
		}
	}
	$admin = get_role( 'administrator' );
	if ( $admin ) {
		$admin->add_cap( LUNA_EXP_PAY_CAP );
	}
}
register_activation_hook( __FILE__, 'luna_exp_activate' );

function luna_exp_deactivate() {
	foreach ( wp_roles()->role_objects as $role ) {
		$role->remove_cap( LUNA_EXP_CAP );
		$role->remove_cap( LUNA_EXP_PAY_CAP );
	}
}
register_deactivation_hook( __FILE__, 'luna_exp_deactivate' );

/** Claims are private posts; the whole claim (incl. receipts + signatures) is JSON in post meta. */
function luna_exp_register_type() {
	register_post_type(
		LUNA_EXP_CPT,
		array(
			'public'       => false,
			'show_ui'      => false,
			'show_in_rest' => false,
			'rewrite'      => false,
			'query_var'    => false,
			'supports'     => array( 'title', 'author' ),
		)
	);
}
add_action( 'init', 'luna_exp_register_type' );

function luna_exp_url() {
	return add_query_arg( 'luna-expense', '1', home_url( '/' ) );
}

function luna_exp_review_url( $token, $uuid ) {
	return add_query_arg(
		array(
			'luna-expense-review' => rawurlencode( $token ),
			'claim'               => rawurlencode( $uuid ),
		),
		home_url( '/' )
	);
}

function luna_exp_default_settings() {
	return array(
		'name'          => 'LUNA DYNAMICS LTD',
		'email'         => 'info.lunadynamics@gmail.com',
		'accName'       => 'Luna Dynamics Accounts',
		'accEmail'      => 'info.lunadynamics@gmail.com',
		'notify'        => 'info.lunadynamics@gmail.com',
	);
}

function luna_exp_settings() {
	$s = get_option( 'luna_exp_settings', array() );
	return is_array( $s ) ? $s : array();
}

/* ---------------------------------------------------------------------------
 * Claim helpers
 * ------------------------------------------------------------------------- */
function luna_exp_find_post( $uuid ) {
	if ( ! preg_match( '/^[A-Za-z0-9-]{6,64}$/', (string) $uuid ) ) {
		return null;
	}
	$q = get_posts(
		array(
			'post_type'      => LUNA_EXP_CPT,
			'post_status'    => 'private',
			'name'           => strtolower( $uuid ),
			'posts_per_page' => 1,
		)
	);
	return $q ? $q[0] : null;
}

function luna_exp_load( $post ) {
	$c = json_decode( (string) get_post_meta( $post->ID, '_luna_claim', true ), true );
	return is_array( $c ) ? $c : null;
}

function luna_exp_num( $v ) {
	$n = (float) str_replace( ',', '', (string) $v );
	return is_finite( $n ) ? $n : 0.0;
}

function luna_exp_totals( $c ) {
	$sub = 0.0;
	foreach ( (array) ( $c['items'] ?? array() ) as $it ) {
		$qty  = ( '' === ( $it['qty'] ?? '' ) ) ? 1 : luna_exp_num( $it['qty'] );
		$sub += round( $qty * luna_exp_num( $it['price'] ?? 0 ), 2 );
	}
	$adv = round( luna_exp_num( $c['advance'] ?? 0 ), 2 );
	return array( 'sub' => round( $sub, 2 ), 'adv' => $adv, 'total' => round( $sub - $adv, 2 ) );
}

function luna_exp_summary( $c ) {
	return array(
		'id'        => $c['id'],
		'number'    => $c['number'] ?? '',
		'date'      => $c['date'] ?? '',
		'emp'       => array( 'name' => $c['emp']['name'] ?? '' ),
		'project'   => $c['project'] ?? '',
		'status'    => $c['status'] ?? 'draft',
		'total'     => luna_exp_totals( $c )['total'],
		'currency'  => $c['currency'] ?? 'KES',
		'updatedAt' => gmdate( 'c' ),
	);
}

function luna_exp_store( $c, $post = null ) {
	$json = wp_json_encode( $c );
	if ( false === $json ) {
		return new WP_Error( 'luna_bad', 'Could not store this claim.', array( 'status' => 400 ) );
	}
	if ( ! $post ) {
		$id = wp_insert_post(
			array(
				'post_type'   => LUNA_EXP_CPT,
				'post_status' => 'private',
				'post_title'  => sanitize_text_field( $c['number'] ?? '' ),
				'post_name'   => strtolower( $c['id'] ),
				'post_author' => get_current_user_id(),
			),
			true
		);
		if ( is_wp_error( $id ) ) {
			return $id;
		}
	} else {
		$id = $post->ID;
		wp_update_post( array( 'ID' => $id, 'post_title' => sanitize_text_field( $c['number'] ?? '' ) ) );
	}
	update_post_meta( $id, '_luna_claim', wp_slash( $json ) );
	update_post_meta( $id, '_luna_summary', wp_slash( wp_json_encode( luna_exp_summary( $c ) ) ) );
	update_post_meta( $id, '_luna_approver_email', strtolower( sanitize_email( $c['approver']['email'] ?? '' ) ) );
	return $id;
}

/* ---------------------------------------------------------------------------
 * Emailed links: one random token per step, stored hashed
 * ------------------------------------------------------------------------- */
function luna_exp_hash( $token ) {
	return hash_hmac( 'sha256', (string) $token, wp_salt( 'auth' ) );
}

function luna_exp_new_token( $post_id, $role ) {
	$token = wp_generate_password( 40, false, false );
	update_post_meta( $post_id, '_luna_tok_' . $role, luna_exp_hash( $token ) );
	return $token;
}

/** Returns 'approver', 'accounts' or '' for the X-Luna-Token header against this claim. */
function luna_exp_token_role( $post, $token = null ) {
	if ( null === $token ) {
		$token = isset( $_SERVER['HTTP_X_LUNA_TOKEN'] ) ? sanitize_text_field( wp_unslash( $_SERVER['HTTP_X_LUNA_TOKEN'] ) ) : '';
	}
	if ( ! $post || '' === $token ) {
		return '';
	}
	$h = luna_exp_hash( $token );
	foreach ( array( 'approver', 'accounts' ) as $role ) {
		$stored = (string) get_post_meta( $post->ID, '_luna_tok_' . $role, true );
		if ( '' !== $stored && hash_equals( $stored, $h ) ) {
			return $role;
		}
	}
	return '';
}

/** May the current visitor see this claim? */
function luna_exp_can_view( $post ) {
	if ( luna_exp_token_role( $post ) ) {
		return true;
	}
	if ( ! is_user_logged_in() || ! current_user_can( LUNA_EXP_CAP ) && ! luna_exp_is_approver( $post ) ) {
		return false;
	}
	return current_user_can( LUNA_EXP_PAY_CAP ) || (int) $post->post_author === get_current_user_id() || luna_exp_is_approver( $post );
}

function luna_exp_is_approver( $post ) {
	$u = wp_get_current_user();
	return $u && $u->exists() && '' !== $u->user_email
		&& strtolower( $u->user_email ) === (string) get_post_meta( $post->ID, '_luna_approver_email', true );
}

/* ---------------------------------------------------------------------------
 * REST API  /wp-json/luna-exp/v1/…
 * ------------------------------------------------------------------------- */
function luna_exp_staff() {
	return is_user_logged_in() && current_user_can( LUNA_EXP_CAP );
}

function luna_exp_rest_routes() {
	$ns = 'luna-exp/v1';
	register_rest_route( $ns, '/bootstrap', array(
		'methods'             => 'GET',
		'callback'            => 'luna_exp_rest_bootstrap',
		'permission_callback' => '__return_true', // checked inside (staff or a valid emailed link)
	) );
	register_rest_route( $ns, '/claims', array(
		array( 'methods' => 'GET', 'callback' => 'luna_exp_rest_list', 'permission_callback' => 'luna_exp_staff' ),
		array( 'methods' => 'POST', 'callback' => 'luna_exp_rest_save', 'permission_callback' => 'luna_exp_staff' ),
	) );
	register_rest_route( $ns, '/claims/(?P<id>[A-Za-z0-9-]+)', array(
		array( 'methods' => 'GET', 'callback' => 'luna_exp_rest_get', 'permission_callback' => '__return_true' ),
		array( 'methods' => 'DELETE', 'callback' => 'luna_exp_rest_delete', 'permission_callback' => 'luna_exp_staff' ),
	) );
	register_rest_route( $ns, '/claims/(?P<id>[A-Za-z0-9-]+)/(?P<action>submit|withdraw|approve|reject|pay)', array(
		'methods'             => 'POST',
		'callback'            => 'luna_exp_rest_action',
		'permission_callback' => '__return_true', // checked per action inside
	) );
	register_rest_route( $ns, '/settings', array(
		'methods'             => 'POST',
		'callback'            => 'luna_exp_rest_settings',
		'permission_callback' => function () {
			return current_user_can( LUNA_EXP_PAY_CAP );
		},
	) );
	register_rest_route( $ns, '/lists', array(
		'methods'             => 'POST',
		'callback'            => 'luna_exp_rest_lists',
		'permission_callback' => 'luna_exp_staff',
	) );
}
add_action( 'rest_api_init', 'luna_exp_rest_routes' );

function luna_exp_err( $msg, $status = 400 ) {
	return new WP_Error( 'luna_exp', $msg, array( 'status' => $status ) );
}

function luna_exp_rest_bootstrap( WP_REST_Request $r ) {
	$lists = get_option( 'luna_exp_lists', array() );
	if ( luna_exp_staff() ) {
		return array(
			'settings'  => (object) luna_exp_settings(),
			'people'    => $lists['people'] ?? array(),
			'approvers' => $lists['approvers'] ?? array(),
		);
	}
	// reviewers from an emailed link only need the company settings
	$post = luna_exp_find_post( (string) $r->get_param( 'claim' ) );
	if ( $post && luna_exp_can_view( $post ) ) {
		return array( 'settings' => (object) luna_exp_settings(), 'people' => array(), 'approvers' => array() );
	}
	return luna_exp_err( 'Please log in.', 401 );
}

function luna_exp_rest_list() {
	$args = array(
		'post_type'      => LUNA_EXP_CPT,
		'post_status'    => 'private',
		'posts_per_page' => 500,
		'orderby'        => 'date',
		'order'          => 'DESC',
	);
	$out = array();
	foreach ( get_posts( $args ) as $p ) {
		if ( ! luna_exp_can_view( $p ) ) {
			continue;
		}
		$s = json_decode( (string) get_post_meta( $p->ID, '_luna_summary', true ), true );
		if ( $s ) {
			$out[] = $s;
		}
	}
	return $out;
}

function luna_exp_rest_get( WP_REST_Request $r ) {
	$post = luna_exp_find_post( $r['id'] );
	if ( ! $post ) {
		return luna_exp_err( 'Claim not found.', 404 );
	}
	if ( ! luna_exp_can_view( $post ) ) {
		return luna_exp_err( 'This link has expired or you are not allowed to see this claim.', 403 );
	}
	return array( 'claim' => luna_exp_load( $post ) );
}

function luna_exp_rest_save( WP_REST_Request $r ) {
	$c = $r->get_param( 'claim' );
	if ( ! is_array( $c ) || empty( $c['id'] ) || ! preg_match( '/^[A-Za-z0-9-]{6,64}$/', $c['id'] ) ) {
		return luna_exp_err( 'Invalid claim.' );
	}
	if ( strlen( (string) wp_json_encode( $c ) ) > 40 * 1024 * 1024 ) {
		return luna_exp_err( 'This claim is too large (over 40 MB). Attach fewer or smaller receipts.' );
	}
	$post = luna_exp_find_post( $c['id'] );
	if ( $post ) {
		if ( ! luna_exp_can_view( $post ) ) {
			return luna_exp_err( 'Not allowed.', 403 );
		}
		$old = luna_exp_load( $post );
		if ( ! in_array( $old['status'] ?? 'draft', array( 'draft', 'rejected' ), true ) ) {
			return luna_exp_err( 'This claim has been submitted and is locked. Withdraw it first to edit.', 409 );
		}
		// the workflow fields are owned by the server
		foreach ( array( 'status', 'sigs', 'log', 'payRef', 'rejectNote' ) as $k ) {
			$c[ $k ] = $old[ $k ] ?? null;
		}
	} else {
		$c['status'] = 'draft';
		$c['sigs']   = new stdClass();
		$c['log']    = array();
	}
	// claim numbers must be unique
	foreach ( get_posts( array( 'post_type' => LUNA_EXP_CPT, 'post_status' => 'private', 'title' => $c['number'] ?? '', 'posts_per_page' => 5 ) ) as $p ) {
		if ( ! $post || $p->ID !== $post->ID ) {
			return luna_exp_err( 'Claim number ' . ( $c['number'] ?? '' ) . ' is already used. Change the number.', 409 );
		}
	}
	$id = luna_exp_store( $c, $post );
	if ( is_wp_error( $id ) ) {
		return $id;
	}
	return array( 'claim' => $c );
}

function luna_exp_rest_delete( WP_REST_Request $r ) {
	$post = luna_exp_find_post( $r['id'] );
	if ( ! $post || ! luna_exp_can_view( $post ) ) {
		return luna_exp_err( 'Claim not found.', 404 );
	}
	$c = luna_exp_load( $post );
	if ( ! current_user_can( LUNA_EXP_PAY_CAP ) && ! in_array( $c['status'] ?? 'draft', array( 'draft', 'rejected' ), true ) ) {
		return luna_exp_err( 'Only accounts can delete a claim that has been submitted.', 403 );
	}
	wp_delete_post( $post->ID, true );
	return array( 'ok' => true );
}

function luna_exp_rest_settings( WP_REST_Request $r ) {
	$s = $r->get_param( 'settings' );
	if ( ! is_array( $s ) ) {
		return luna_exp_err( 'Invalid settings.' );
	}
	$clean = array();
	foreach ( $s as $k => $v ) {
		if ( is_string( $k ) && is_scalar( $v ) ) {
			$clean[ preg_replace( "/[^A-Za-z0-9_]/", "", $k ) ] = sanitize_textarea_field( (string) $v );
		}
	}
	update_option( 'luna_exp_settings', $clean, false );
	return array( 'ok' => true );
}

function luna_exp_rest_lists( WP_REST_Request $r ) {
	$clean = function ( $rows ) {
		$out = array();
		foreach ( (array) $rows as $row ) {
			if ( is_array( $row ) ) {
				$out[] = array_map( 'sanitize_text_field', array_filter( $row, 'is_scalar' ) );
			}
		}
		return array_slice( $out, 0, 1000 );
	};
	update_option( 'luna_exp_lists', array( 'people' => $clean( $r['people'] ), 'approvers' => $clean( $r['approvers'] ) ), false );
	return array( 'ok' => true );
}

/* ---------------------------------------------------------------------------
 * The workflow (same rules as transition() in app.js)
 * ------------------------------------------------------------------------- */
function luna_exp_rest_action( WP_REST_Request $r ) {
	$post = luna_exp_find_post( $r['id'] );
	if ( ! $post ) {
		return luna_exp_err( 'Claim not found.', 404 );
	}
	$c      = luna_exp_load( $post );
	$action = $r['action'];
	$tok    = luna_exp_token_role( $post );
	$me     = wp_get_current_user();
	$staff  = luna_exp_staff() && luna_exp_can_view( $post );

	$allowed = array(
		'submit'   => $staff,
		'withdraw' => $staff,
		'approve'  => 'approver' === $tok || luna_exp_is_approver( $post ),
		'reject'   => 'approver' === $tok || luna_exp_is_approver( $post ),
		'pay'      => 'accounts' === $tok || current_user_can( LUNA_EXP_PAY_CAP ),
	);
	if ( empty( $allowed[ $action ] ) ) {
		return luna_exp_err( 'You are not allowed to do this, or the link has expired.', 403 );
	}

	$status = $c['status'] ?? 'draft';
	$need   = function ( ...$ok ) use ( $status ) {
		return in_array( $status, $ok, true );
	};
	$sig = (string) $r->get_param( 'sig' );
	$now = gmdate( 'c' );
	$c['sigs'] = (array) ( $c['sigs'] ?? array() );
	$c['log']  = (array) ( $c['log'] ?? array() );
	$sig_ok    = (bool) preg_match( '#^data:image/png;base64,[A-Za-z0-9+/=]+$#', $sig ) && strlen( $sig ) < 2 * 1024 * 1024;
	$who_name  = $me && $me->exists() ? $me->display_name : '';

	switch ( $action ) {
		case 'submit':
			if ( ! $need( 'draft', 'rejected' ) ) {
				return luna_exp_err( 'This claim has already been submitted.', 409 );
			}
			if ( ! $sig_ok ) {
				return luna_exp_err( 'A signature is required.' );
			}
			if ( ! is_email( $c['approver']['email'] ?? '' ) ) {
				return luna_exp_err( 'Enter a valid approver email.' );
			}
			$c['sigs']       = array( 'claimant' => array( 'img' => $sig, 'name' => $c['emp']['name'] ?? '', 'at' => $now ) );
			$c['status']     = 'pending';
			$c['rejectNote'] = '';
			$c['log'][]      = array( 'at' => $now, 'who' => $c['emp']['name'] ?? $who_name, 'text' => 'Signed and submitted to ' . ( $c['approver']['name'] ?? '' ) . ' for approval' );
			break;
		case 'withdraw':
			if ( ! $need( 'pending' ) ) {
				return luna_exp_err( 'Only a claim awaiting approval can be withdrawn.', 409 );
			}
			$c['sigs']   = array();
			$c['status'] = 'draft';
			$c['log'][]  = array( 'at' => $now, 'who' => $who_name, 'text' => 'Withdrew the claim to edit it' );
			delete_post_meta( $post->ID, '_luna_tok_approver' );
			break;
		case 'approve':
			if ( ! $need( 'pending' ) ) {
				return luna_exp_err( 'This claim is not awaiting approval.', 409 );
			}
			if ( ! $sig_ok ) {
				return luna_exp_err( 'A signature is required.' );
			}
			$note                    = sanitize_text_field( (string) $r->get_param( 'note' ) );
			$c['sigs']['approver']   = array( 'img' => $sig, 'name' => $c['approver']['name'] ?? '', 'at' => $now );
			$c['status']             = 'approved';
			$c['log'][]              = array( 'at' => $now, 'who' => $c['approver']['name'] ?? '', 'text' => 'Approved and signed' . ( $note ? ' – “' . $note . '”' : '' ) );
			break;
		case 'reject':
			if ( ! $need( 'pending' ) ) {
				return luna_exp_err( 'This claim is not awaiting approval.', 409 );
			}
			$note = sanitize_textarea_field( (string) $r->get_param( 'note' ) );
			if ( '' === trim( $note ) ) {
				return luna_exp_err( 'Please give a reason.' );
			}
			$c['sigs']       = array();
			$c['status']     = 'rejected';
			$c['rejectNote'] = $note;
			$c['log'][]      = array( 'at' => $now, 'who' => $c['approver']['name'] ?? '', 'text' => 'Returned for changes – “' . $note . '”' );
			delete_post_meta( $post->ID, '_luna_tok_approver' );
			break;
		case 'pay':
			if ( ! $need( 'approved' ) ) {
				return luna_exp_err( 'This claim is not approved yet.', 409 );
			}
			if ( ! $sig_ok ) {
				return luna_exp_err( 'A signature is required.' );
			}
			$c['sigs']['accounts'] = array( 'img' => $sig, 'name' => $c['accounts']['name'] ?? '', 'at' => $now );
			$c['status']           = 'paid';
			$c['payRef']           = sanitize_text_field( (string) $r->get_param( 'payRef' ) );
			$c['log'][]            = array( 'at' => $now, 'who' => $c['accounts']['name'] ?? '', 'text' => 'Signed and confirmed payment' . ( $c['payRef'] ? ' (ref ' . $c['payRef'] . ')' : '' ) );
			break;
	}

	$c['sigs'] = (object) $c['sigs'];
	luna_exp_store( $c, $post );
	$mailed = luna_exp_notify( $post, $c, $action );
	return array( 'claim' => $c, 'mailed' => $mailed );
}

/* ---------------------------------------------------------------------------
 * Emails
 * ------------------------------------------------------------------------- */
function luna_exp_money( $n, $cur ) {
	return $cur . ' ' . number_format( (float) $n, 2 );
}

function luna_exp_summary_html( $c ) {
	$t   = luna_exp_totals( $c );
	$cur = $c['currency'] ?? 'KES';
	$e   = $c['emp'] ?? array();
	$rows = '';
	$n    = 0;
	foreach ( (array) ( $c['items'] ?? array() ) as $it ) {
		if ( '' === ( $it['desc'] ?? '' ) && ! luna_exp_num( $it['price'] ?? 0 ) ) {
			continue;
		}
		$n++;
		$qty   = ( '' === ( $it['qty'] ?? '' ) ) ? 1 : luna_exp_num( $it['qty'] );
		$rows .= '<tr><td>' . $n . '</td><td>' . esc_html( $it['date'] ?? '' ) . '</td><td>' . esc_html( $it['cat'] ?? '' ) . '</td><td>' . esc_html( $it['desc'] ?? '' )
			. '</td><td>' . esc_html( $it['receipt'] ?? '' ) . ( ! empty( $it['receipts'] ) ? ' 📎' : '' ) . '</td><td style="text-align:right">' . esc_html( luna_exp_money( $qty * luna_exp_num( $it['price'] ?? 0 ), $cur ) ) . '</td></tr>';
	}
	$td  = 'style="padding:4px 8px;border:1px solid #d9dce3"';
	$net = $t['total'] < 0 ? 'Refund due to company' : 'Amount due to claimant';
	$sig = '';
	foreach ( array( 'claimant' => 'Claimed by', 'approver' => 'Approved by', 'accounts' => 'Paid by' ) as $k => $label ) {
		$s = (array) ( ( (array) ( $c['sigs'] ?? array() ) )[ $k ] ?? array() );
		if ( $s ) {
			$sig .= '<tr><td ' . $td . '><b>' . $label . '</b></td><td ' . $td . '>' . esc_html( $s['name'] ?? '' ) . ' – signed ' . esc_html( gmdate( 'd M Y H:i', strtotime( $s['at'] ?? 'now' ) ) ) . ' UTC</td></tr>';
		}
	}
	return '<table style="border-collapse:collapse;font:14px Arial,sans-serif">'
		. '<tr><td ' . $td . '><b>Claim</b></td><td ' . $td . '>' . esc_html( $c['number'] ?? '' ) . ' (' . esc_html( $c['date'] ?? '' ) . ')</td></tr>'
		. '<tr><td ' . $td . '><b>Claimant</b></td><td ' . $td . '>' . esc_html( trim( ( $e['name'] ?? '' ) . ' ' . ( $e['id'] ?? '' ) ) ) . ( ! empty( $e['dept'] ) ? ', ' . esc_html( $e['dept'] ) : '' ) . '</td></tr>'
		. ( ! empty( $c['project'] ) ? '<tr><td ' . $td . '><b>Project</b></td><td ' . $td . '>' . esc_html( $c['project'] ) . '</td></tr>' : '' )
		. ( ! empty( $c['purpose'] ) ? '<tr><td ' . $td . '><b>Purpose</b></td><td ' . $td . '>' . esc_html( $c['purpose'] ) . '</td></tr>' : '' )
		. '<tr><td ' . $td . '><b>Total expenses</b></td><td ' . $td . '>' . esc_html( luna_exp_money( $t['sub'], $cur ) ) . '</td></tr>'
		. ( $t['adv'] ? '<tr><td ' . $td . '><b>Less advance</b></td><td ' . $td . '>' . esc_html( luna_exp_money( $t['adv'], $cur ) ) . '</td></tr>' : '' )
		. '<tr><td ' . $td . '><b>' . $net . '</b></td><td ' . $td . '><b>' . esc_html( luna_exp_money( abs( $t['total'] ), $cur ) ) . '</b></td></tr>'
		. '<tr><td ' . $td . '><b>Pay to</b></td><td ' . $td . '>' . esc_html( $e['pay'] ?? '' ) . '</td></tr>'
		. ( ! empty( $c['payRef'] ) ? '<tr><td ' . $td . '><b>Payment ref</b></td><td ' . $td . '>' . esc_html( $c['payRef'] ) . '</td></tr>' : '' )
		. $sig . '</table>'
		. '<p style="font:13px Arial,sans-serif;margin:14px 0 4px"><b>Expenses</b></p>'
		. '<table style="border-collapse:collapse;font:13px Arial,sans-serif" border="1" cellpadding="4"><tr style="background:#f4cccc"><th>#</th><th>Date</th><th>Category</th><th>Description</th><th>Receipt</th><th>Amount</th></tr>' . $rows . '</table>';
}

function luna_exp_send( $to, $cc, $subject, $intro, $c, $button_url = '', $button_label = '' ) {
	$to = array_values( array_unique( array_filter( array_map( 'sanitize_email', (array) $to ), 'is_email' ) ) );
	$cc = array_values( array_diff( array_unique( array_filter( array_map( 'sanitize_email', (array) $cc ), 'is_email' ) ), $to ) );
	if ( ! $to ) {
		return false;
	}
	$btn  = $button_url ? '<p style="margin:20px 0"><a href="' . esc_url( $button_url ) . '" style="background:#1f3f8f;color:#fff;padding:12px 22px;border-radius:6px;text-decoration:none;font:600 15px Arial,sans-serif">' . esc_html( $button_label ) . '</a></p>' : '';
	$html = '<div style="font:14px Arial,sans-serif;color:#222;max-width:720px">'
		. '<div style="background:#660000;color:#fff;padding:10px 14px;font-weight:700;letter-spacing:.05em">LUNA DYNAMICS – EXPENSE CLAIM</div>'
		. '<p>' . $intro . '</p>' . $btn . luna_exp_summary_html( $c )
		. '<p style="color:#777;font-size:12px;margin-top:20px">Sent automatically by the Luna Dynamics expense claim system.</p></div>';
	$headers = array( 'Content-Type: text/html; charset=UTF-8' );
	foreach ( $cc as $addr ) {
		$headers[] = 'Cc: ' . $addr;
	}
	return wp_mail( $to, $subject, $html, $headers );
}

function luna_exp_notify( $post, $c, $action ) {
	$s      = array_merge( luna_exp_default_settings(), luna_exp_settings() );
	$num    = $c['number'] ?? '';
	$emp    = $c['emp'] ?? array();
	$appr   = $c['approver'] ?? array();
	$acc    = $c['accounts'] ?? array();
	$name   = esc_html( $emp['name'] ?? '' );
	switch ( $action ) {
		case 'submit':
			$tok = luna_exp_new_token( $post->ID, 'approver' );
			return luna_exp_send( $appr['email'] ?? '', $emp['email'] ?? '', "Expense claim {$num} from " . ( $emp['name'] ?? '' ) . ' needs your approval',
				'Hello ' . esc_html( $appr['name'] ?? '' ) . ',<br><br>' . $name . ' has signed and submitted the expense claim below. Open it to see the receipts, then approve with your signature or return it for changes.',
				$c, luna_exp_review_url( $tok, $c['id'] ), 'Review & approve claim' );
		case 'approve':
			$tok = luna_exp_new_token( $post->ID, 'accounts' );
			return luna_exp_send( $acc['email'] ?? '', $emp['email'] ?? '', "Expense claim {$num} approved – ready for payment",
				'Hello ' . esc_html( $acc['name'] ?? '' ) . ',<br><br>Expense claim ' . esc_html( $num ) . ' from ' . $name . ' was approved by ' . esc_html( $appr['name'] ?? '' ) . '. Pay the claimant, then open the claim and sign to confirm payment.',
				$c, luna_exp_review_url( $tok, $c['id'] ), 'Open claim & confirm payment' );
		case 'reject':
			return luna_exp_send( $emp['email'] ?? '', array(), "Expense claim {$num} returned for changes",
				'Hello ' . $name . ',<br><br>' . esc_html( $appr['name'] ?? '' ) . ' returned your expense claim: <b>“' . esc_html( $c['rejectNote'] ?? '' ) . '”</b><br>Please update it and sign &amp; submit again.',
				$c, luna_exp_url(), 'Open expense claims' );
		case 'pay':
			delete_post_meta( $post->ID, '_luna_tok_approver' );
			return luna_exp_send( array( $emp['email'] ?? '', $appr['email'] ?? '', $s['notify'] ), array( $acc['email'] ?? '' ), "Expense claim {$num} – payment processing summary",
				'Expense claim <b>' . esc_html( $num ) . '</b> has been approved and signed off by accounts. Summary for payment processing:',
				$c, luna_exp_url(), 'Open expense claims' );
	}
	return false;
}

/* ---------------------------------------------------------------------------
 * Serving the app (staff page, emailed review links, the bundled PDF reader)
 * ------------------------------------------------------------------------- */
function luna_exp_read( $file ) {
	$path = LUNA_EXP_APP_DIR . $file;
	return is_readable( $path ) ? (string) file_get_contents( $path ) : ''; // phpcs:ignore WordPress.WP_Filesystem
}

function luna_exp_render_app( $config ) {
	$html = luna_exp_read( 'index.html' );
	$css  = luna_exp_read( 'styles.css' );
	$js   = luna_exp_read( 'app.js' );
	$png  = luna_exp_read( 'assets/logo.png' );
	if ( '' === $html || '' === $css || '' === $js ) {
		return '';
	}
	$logo = 'data:image/png;base64,' . base64_encode( $png ); // phpcs:ignore WordPress.PHP.DiscouragedPHPFunctions
	$cfg  = '<script>window.LUNA_EXP_CONFIG=' . wp_json_encode( $config, JSON_HEX_TAG | JSON_HEX_AMP ) . ';</script>';
	$js   = str_replace( 'assets/logo.png', $logo, $js );
	$html = str_replace( 'assets/logo.png', $logo, $html );
	$html = str_replace( '<link rel="stylesheet" href="styles.css">', '<style>' . $css . '</style>', $html );
	$html = str_replace( '<script src="app.js"></script>', $cfg . '<script>' . $js . '</script>', $html );
	if ( empty( $config['review'] ) ) {
		$back = '<a class="btnlink" href="' . esc_url( admin_url() ) . '">&larr; Dashboard</a>';
		$html = str_replace( '<div class="actions">', '<div class="actions">' . $back, $html );
	}
	return $html;
}

function luna_exp_output( $html ) {
	nocache_headers();
	header( 'Content-Type: text/html; charset=utf-8' );
	header( 'X-Robots-Tag: noindex, nofollow' );
	header( 'X-Frame-Options: SAMEORIGIN' );
	header( 'Referrer-Policy: no-referrer' );
	echo $html; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- the plugin's own app files.
	exit;
}

function luna_exp_base_config() {
	$u = wp_get_current_user();
	return array(
		'api'    => esc_url_raw( rest_url( 'luna-exp/v1/' ) ),
		'nonce'  => wp_create_nonce( 'wp_rest' ),
		'vendor' => add_query_arg( 'luna-expense-asset', '', home_url( '/' ) ),
		'user'   => $u && $u->exists() ? array(
			'name'   => $u->display_name,
			'email'  => $u->user_email,
			'canPay' => current_user_can( LUNA_EXP_PAY_CAP ),
		) : null,
	);
}

function luna_exp_serve() {
	// phpcs:disable WordPress.Security.NonceVerification.Recommended
	if ( isset( $_GET['luna-expense-asset'] ) ) {
		$file = sanitize_file_name( wp_unslash( $_GET['luna-expense-asset'] ) );
		if ( ! in_array( $file, array( 'pdf.min.js', 'pdf.worker.min.js' ), true ) || ! is_user_logged_in() ) {
			status_header( 404 );
			exit;
		}
		header( 'Content-Type: application/javascript; charset=utf-8' );
		header( 'Cache-Control: private, max-age=604800' );
		echo luna_exp_read( 'assets/vendor/' . $file ); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped
		exit;
	}

	if ( isset( $_GET['luna-expense-review'], $_GET['claim'] ) ) {
		$token = sanitize_text_field( wp_unslash( $_GET['luna-expense-review'] ) );
		$post  = luna_exp_find_post( sanitize_text_field( wp_unslash( $_GET['claim'] ) ) );
		$role  = luna_exp_token_role( $post, $token );
		if ( ! $role ) {
			wp_die( esc_html__( 'This link has expired or is not valid. The claim may have been withdrawn or already processed.', 'luna-expense-claims' ), esc_html__( 'Link expired', 'luna-expense-claims' ), array( 'response' => 403 ) );
		}
		$cfg           = luna_exp_base_config();
		$cfg['review'] = array( 'token' => $token, 'claimId' => luna_exp_load( $post )['id'], 'role' => $role );
		$cfg['api']    = esc_url_raw( rest_url( 'luna-exp/v1/' ) );
		luna_exp_output( luna_exp_render_app( $cfg ) );
	}

	if ( ! isset( $_GET['luna-expense'] ) ) {
		return;
	}
	// phpcs:enable
	if ( ! is_user_logged_in() ) {
		auth_redirect();
	}
	if ( ! current_user_can( LUNA_EXP_CAP ) ) {
		wp_die( esc_html__( 'Your account is not allowed to create expense claims. Ask an administrator for access.', 'luna-expense-claims' ), esc_html__( 'Not allowed', 'luna-expense-claims' ), array( 'response' => 403 ) );
	}
	$html = luna_exp_render_app( luna_exp_base_config() );
	if ( '' === $html ) {
		wp_die( esc_html__( 'The expense claim app files are missing from the plugin folder. Reinstall the plugin.', 'luna-expense-claims' ) );
	}
	luna_exp_output( $html );
}
add_action( 'template_redirect', 'luna_exp_serve', 0 );

/* ---------------------------------------------------------------------------
 * Button shortcode, dashboard menu, admin bar
 * ------------------------------------------------------------------------- */
function luna_exp_button_shortcode( $atts ) {
	$a = shortcode_atts( array( 'label' => 'New expense claim', 'new_tab' => 'yes', 'align' => 'left' ), $atts, 'luna_expense_button' );
	if ( ! luna_exp_staff() ) {
		return '';
	}
	$align  = in_array( $a['align'], array( 'left', 'center', 'right' ), true ) ? $a['align'] : 'left';
	$target = ( 'yes' === $a['new_tab'] ) ? ' target="_blank" rel="noopener"' : '';
	return '<div style="text-align:' . esc_attr( $align ) . '"><a href="' . esc_url( luna_exp_url() ) . '"' . $target
		. ' style="display:inline-block;background:#1f3f8f;color:#fff;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:6px">'
		. esc_html( $a['label'] ) . '</a></div>';
}
add_shortcode( 'luna_expense_button', 'luna_exp_button_shortcode' );

function luna_exp_admin_menu() {
	add_menu_page( __( 'Expense claims', 'luna-expense-claims' ), __( 'Expense claims', 'luna-expense-claims' ), LUNA_EXP_CAP, 'luna-expense-claims', 'luna_exp_admin_page', 'dashicons-money-alt', 27 );
}
add_action( 'admin_menu', 'luna_exp_admin_menu' );

function luna_exp_admin_page() {
	?>
	<div class="wrap">
		<h1><?php esc_html_e( 'Luna expense claims', 'luna-expense-claims' ); ?></h1>
		<p><a class="button button-primary button-hero" href="<?php echo esc_url( luna_exp_url() ); ?>" target="_blank" rel="noopener"><?php esc_html_e( 'Open expense claims', 'luna-expense-claims' ); ?></a></p>
		<h2><?php esc_html_e( 'How it works', 'luna-expense-claims' ); ?></h2>
		<ol>
			<li><?php esc_html_e( 'Staff fill in a claim, attach receipts (photos or PDFs) and click “Sign & submit” – they upload a signature image; its background is removed automatically.', 'luna-expense-claims' ); ?></li>
			<li><?php esc_html_e( 'The approver is emailed a private link: they review the claim and receipts and approve with their own signature (no WordPress account needed), or return it.', 'luna-expense-claims' ); ?></li>
			<li><?php esc_html_e( 'Accounts is emailed a link, pays, and signs to confirm. A payment summary is emailed to the claimant, the approver and the notification address.', 'luna-expense-claims' ); ?></li>
		</ol>
		<p><?php esc_html_e( 'Button for any page (Elementor “Shortcode” widget):', 'luna-expense-claims' ); ?> <code>[luna_expense_button]</code></p>
		<p><strong><?php esc_html_e( 'Email delivery:', 'luna-expense-claims' ); ?></strong> <?php esc_html_e( 'install an SMTP plugin (e.g. WP Mail SMTP) so notification emails are not marked as spam.', 'luna-expense-claims' ); ?></p>
	</div>
	<?php
}

function luna_exp_admin_bar( $bar ) {
	if ( ! luna_exp_staff() ) {
		return;
	}
	$bar->add_node( array( 'id' => 'luna-new-expense', 'parent' => 'new-content', 'title' => __( 'Expense claim', 'luna-expense-claims' ), 'href' => luna_exp_url(), 'meta' => array( 'target' => '_blank' ) ) );
}
add_action( 'admin_bar_menu', 'luna_exp_admin_bar', 81 );
