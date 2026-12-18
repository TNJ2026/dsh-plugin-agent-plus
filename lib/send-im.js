// Keep confirmed failures distinct from an ambiguous receipt.
export async function sendIm(im, destination, body, op, signal) {
  if (!im?.send) return 'failed'
  try {
    const result = await im.send(destination, body, { operationId: op, ...(signal && { signal }) })
    return result.status === 'confirmed' ? 'sent' : result.status === 'failed' ? 'failed' : 'unknown'
  } catch (error) {
    return error.name === 'ImError' && ['access', 'unavailable'].includes(error.code) ? 'failed' : 'unknown'
  }
}
