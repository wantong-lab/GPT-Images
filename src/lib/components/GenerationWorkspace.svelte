<script lang="ts">
	import { ImagePlus, LoaderCircle, SlidersHorizontal, Upload, WandSparkles } from '@lucide/svelte';
</script>

<section class="workspace-card" aria-labelledby="generation-title">
	<header class="workspace-header">
		<div>
			<p class="section-kicker">图片任务</p>
			<h2 id="generation-title">创建图片</h2>
		</div>
		<span class="workspace-state">
			<LoaderCircle aria-hidden="true" size={15} strokeWidth={1.8} />
			等待服务接入
		</span>
	</header>

	<form class="generation-form" onsubmit={(event) => event.preventDefault()}>
		<fieldset disabled aria-describedby="workspace-status">
			<legend class="sr-only">图片生成参数</legend>

			<div class="form-field">
				<label for="prompt">提示词</label>
				<textarea id="prompt" rows="5" placeholder="描述你希望创建的图片"></textarea>
			</div>

			<div class="parameter-grid">
				<div class="form-field">
					<label for="model">模型</label>
					<select id="model">
						<option>等待同步</option>
					</select>
				</div>
				<div class="form-field">
					<label for="size">尺寸</label>
					<select id="size">
						<option>等待同步</option>
					</select>
				</div>
				<div class="form-field">
					<label for="count">数量</label>
					<input id="count" type="number" min="1" max="10" value="1" />
				</div>
			</div>

			<div class="form-field">
				<span class="field-label">参考图片</span>
				<div class="upload-placeholder">
					<ImagePlus aria-hidden="true" size={20} strokeWidth={1.6} />
					<span>尚未添加图片</span>
					<button type="button" class="secondary-button">
						<Upload aria-hidden="true" size={15} strokeWidth={1.8} />
						选择文件
					</button>
				</div>
			</div>

			<div class="advanced-placeholder">
				<SlidersHorizontal aria-hidden="true" size={16} strokeWidth={1.8} />
				<span>高级参数将在模型同步后显示</span>
			</div>

			<button type="submit" class="primary-button">
				<WandSparkles aria-hidden="true" size={17} strokeWidth={1.8} />
				生成服务尚未接入
			</button>
		</fieldset>
	</form>

	<p id="workspace-status" class="workspace-notice" role="status" aria-live="polite">
		任务接口接入完成后，此工作区将自动启用。
	</p>
</section>
