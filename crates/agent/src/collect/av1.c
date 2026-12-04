// The few SVT-AV1 calls the browser view makes, so Rust binds four plain
// functions instead of the library's large configuration struct.
#include <stdlib.h>
#include <EbSvtAv1Enc.h>

typedef struct {
    EbComponentType *h;
    EbSvtAv1EncConfiguration cfg;
    uint32_t w, height;
    int64_t pts;
} CdashAv1;

static int set(EbSvtAv1EncConfiguration *c, const char *name, const char *value) {
    return svt_av1_enc_parse_parameter(c, name, value) == EB_ErrorNone;
}

void cdash_av1_close(CdashAv1 *e) {
    svt_av1_enc_deinit(e->h);
    svt_av1_enc_deinit_handle(e->h);
    free(e);
}

// The design's spike: ~42 dB at ~2 KB a scrolling frame. Low delay without
// lookahead puts one packet out per picture in, so a still page's last picture
// is never held back; keyint -1 means no key frame after the first.
CdashAv1 *cdash_av1_open(uint32_t w, uint32_t h) {
    CdashAv1 *e = calloc(1, sizeof *e);
    if (!e) return NULL;
    if (svt_av1_enc_init_handle(&e->h, &e->cfg) != EB_ErrorNone) {
        free(e);
        return NULL;
    }
    e->w = w;
    e->height = h;
    e->cfg.source_width = w;
    e->cfg.source_height = h;
    e->cfg.frame_rate_numerator = 15;
    e->cfg.frame_rate_denominator = 1;
    e->cfg.encoder_bit_depth = 8;
    if (!set(&e->cfg, "preset", "8") || !set(&e->cfg, "crf", "40") || !set(&e->cfg, "scm", "1") ||
        !set(&e->cfg, "pred-struct", "1") || !set(&e->cfg, "lookahead", "0") || !set(&e->cfg, "keyint", "-1") ||
        !set(&e->cfg, "lp", "1") || svt_av1_enc_set_parameter(e->h, &e->cfg) != EB_ErrorNone ||
        svt_av1_enc_init(e->h) != EB_ErrorNone) {
        cdash_av1_close(e);
        return NULL;
    }
    return e;
}

// One I420 picture in, its packet out. The packet stays valid until
// cdash_av1_release; NULL when the encoder failed.
void *cdash_av1_encode(CdashAv1 *e, const uint8_t *y, const uint8_t *u, const uint8_t *v, uint32_t y_stride,
                       uint32_t uv_stride, const uint8_t **data, uint32_t *len, int *key) {
    EbSvtIOFormat pic = {(uint8_t *)y, (uint8_t *)u, (uint8_t *)v, y_stride, uv_stride, uv_stride};
    EbBufferHeaderType in = {0};
    in.size = sizeof in;
    in.p_buffer = (uint8_t *)&pic;
    in.n_filled_len = y_stride * e->height + uv_stride * ((e->height + 1) / 2) * 2;
    in.pts = e->pts++;
    in.pic_type = EB_AV1_INVALID_PICTURE; // the encoder decides
    if (svt_av1_enc_send_picture(e->h, &in) != EB_ErrorNone) return NULL;
    EbBufferHeaderType *out = NULL;
    // Blocking: in low delay it returns once this picture is coded.
    if (svt_av1_enc_get_packet(e->h, &out, 0) != EB_ErrorNone || !out) return NULL;
    *data = out->p_buffer;
    *len = out->n_filled_len;
    *key = out->pic_type == EB_AV1_KEY_PICTURE || out->pic_type == EB_AV1_INTRA_ONLY_PICTURE;
    return out;
}

void cdash_av1_release(void *packet) {
    EbBufferHeaderType *p = packet;
    svt_av1_enc_release_out_buffer(&p);
}
