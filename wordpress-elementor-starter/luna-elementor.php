<?php
/**
 * Plugin Name: Luna Printing Configurator
 * Description: Adds a browser-only 3D model preview and indicative print estimator for Elementor pages.
 * Version: 1.0.0
 * Requires at least: 6.2
 * Requires PHP: 7.4
 * License: GPL-2.0-or-later
 * Text Domain: luna-printing-configurator
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'LUNA_PRINTING_CONFIGURATOR_VERSION', '1.0.0' );
define( 'LUNA_PRINTING_CONFIGURATOR_URL', plugin_dir_url( __FILE__ ) );

/**
 * Register the shortcode used inside an Elementor Shortcode widget.
 *
 * The uploaded model is read in the visitor's browser and is not sent to
 * WordPress or a third-party service. The CDN libraries are loaded only when
 * the shortcode is present on the page.
 *
 * @return string
 */
function luna_printing_configurator_shortcode() {
	wp_enqueue_style(
		'luna-printing-configurator',
		LUNA_PRINTING_CONFIGURATOR_URL . 'assets/configurator.css',
		array(),
		LUNA_PRINTING_CONFIGURATOR_VERSION
	);
	wp_enqueue_script(
		'luna-printing-configurator',
		LUNA_PRINTING_CONFIGURATOR_URL . 'assets/configurator.js',
		array(),
		LUNA_PRINTING_CONFIGURATOR_VERSION,
		true
	);

	ob_start();
	?>
	<section class="luna-configurator" aria-labelledby="luna-configurator-title">
		<div class="luna-configurator__intro">
			<p class="luna-configurator__eyebrow">CUSTOM PRINT ESTIMATE</p>
			<h2 id="luna-configurator-title">Configure a print</h2>
			<p>Choose a model file and print options. Your file stays in this browser.</p>
		</div>

		<div class="luna-configurator__grid">
			<div class="luna-configurator__controls">
				<label class="luna-configurator__upload" for="luna-model-file">
					<span class="luna-configurator__upload-icon" aria-hidden="true">+</span>
					<strong>Choose a 3D model</strong>
					<span>STL, OBJ, or 3MF · up to 10 MB</span>
					<input
						id="luna-model-file"
						class="luna-configurator__file"
						type="file"
						accept=".stl,.obj,.3mf"
						aria-describedby="luna-model-status"
					>
				</label>
				<p id="luna-model-status" class="luna-configurator__status" role="status" aria-live="polite">
					No model selected.
				</p>

				<label for="luna-material">Material</label>
				<select id="luna-material">
					<option value="PLA">PLA</option>
					<option value="PETG">PETG</option>
					<option value="ABS">ABS</option>
					<option value="TPU">TPU</option>
				</select>

				<label for="luna-colour">Output colour</label>
				<select id="luna-colour">
					<option value="#20252f">Black</option>
					<option value="#f2f1eb">White</option>
					<option value="#818995">Grey</option>
					<option value="#4776e6">Blue</option>
					<option value="#df5a56">Red</option>
					<option value="#43a882">Green</option>
				</select>

				<label for="luna-quality">Surface quality</label>
				<select id="luna-quality">
					<option value="standard">Standard</option>
					<option value="smooth">Smooth finish</option>
					<option value="detail">High detail</option>
				</select>

				<label for="luna-infill">Infill density <span id="luna-infill-value">15%</span></label>
				<input id="luna-infill" type="range" min="15" max="100" step="1" value="15">
				<p class="luna-configurator__hint">
					Higher infill usually means more material and longer printing time.
				</p>

				<label class="luna-configurator__delivery">
					<input id="luna-delivery" type="checkbox">
					<span>Include estimated delivery</span>
				</label>
			</div>

			<div class="luna-configurator__preview-column">
				<div class="luna-configurator__preview" aria-label="Interactive 3D model preview">
					<div class="luna-configurator__placeholder">
						<span aria-hidden="true">◇</span>
						<p>Your model preview appears here</p>
						<small>Drag to rotate · Scroll to zoom</small>
					</div>
					<canvas class="luna-configurator__canvas" aria-hidden="true"></canvas>
				</div>
				<p class="luna-configurator__dimensions" aria-live="polite"></p>

				<div class="luna-configurator__estimate">
					<div class="luna-configurator__estimate-header">
						<div>
							<p class="luna-configurator__eyebrow">INDICATIVE ESTIMATE</p>
							<h3 class="luna-configurator__total">Upload a model</h3>
						</div>
						<span>USD</span>
					</div>
					<div class="luna-configurator__breakdown"></div>
					<p class="luna-configurator__disclaimer">
						Demo estimate only, not a slicer quote. It excludes tax and final
						printer/material availability. Confirmed pricing requires a
						technical review. No order is placed and no payment is taken.
					</p>
				</div>
			</div>
		</div>
	</section>
	<?php
	return (string) ob_get_clean();
}
add_shortcode( 'luna_print_configurator', 'luna_printing_configurator_shortcode' );
