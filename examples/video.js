import * as THREE from 'three';
import * as shot from '../cli/examples/assembly.mjs';

const button = document.querySelector('#export'), cancel = document.querySelector('#cancel');
const link = document.querySelector('a'), player = document.querySelector('video');
const status = document.querySelector('output');
const animation = {...shot.output,...shot.setup({THREE}),frame:shot.frame};
button.onclick = async () => {
  const controller = new AbortController();
  cancel.onclick = () => controller.abort();
  cancel.disabled = false;
  button.disabled = true;
  status.value = 'Preparing…';
  try {
    const {renderVideo} = await import('@meimu/mutracer/video');
    const blob = await renderVideo({...animation,preset:document.querySelector('select').value,
      signal:controller.signal,
      weightsBaseUrl:'/oidn/weights/',
      temporalWeightsUrl:'/oidn/weights/rtvtdu_col_dsalb_nrm_rgh_z_mvzb_i8.tza',
      onProgress({completed,total}) { status.value = completed + ' / ' + total; }
    });
    if (link.href) URL.revokeObjectURL(link.href);
    player.src = link.href = URL.createObjectURL(blob);
    link.hidden = false;
    await player.play();
  } catch (error) {
    status.value = controller.signal.aborted ? 'Cancelled' : error.message;
  } finally {
    cancel.disabled = true;
    button.disabled = false;
  }
};
