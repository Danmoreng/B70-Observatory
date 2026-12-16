import { z } from 'zod';
import { arr, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';

export const imageBackend = { engine: 'XE Imagen', model: 'Ideogram 4.6 Dev' } as const;
export const imageBackendLabel = `${imageBackend.engine} (${imageBackend.model})`;

const hex = '^#[A-Fa-f0-9]{6}$';
const color = z.string().regex(new RegExp(hex));
const description = z.string().trim().min(1).max(2048);
const coord = z.number().int().min(0).max(1000);
const region = z
  .object({
    type: z.enum(['obj', 'text']),
    desc: description,
    text: description.optional(),
    bbox: z
      .tuple([coord, coord, coord, coord])
      .refine(([t, l, b, r]) => t < b && l < r, 'Use [top,left,bottom,right] with positive area.'),
    color_palette: z.array(color).max(5).optional(),
  })
  .strict()
  .refine((r) => (r.type === 'text') === !!r.text, 'Only text boxes require exact text.');
export const LayoutSchema = z
  .object({
    background: description.optional(),
    style: z.enum(['none', 'photo', 'art_style']).optional(),
    photo: description.optional(),
    art_style: description.optional(),
    medium: description.optional(),
    lighting: description.optional(),
    aesthetics: description.optional(),
    color_palette: z.array(color).max(16).optional(),
    elements: z.array(region).max(32).optional(),
  })
  .strict()
  .refine(
    (l) =>
      !(l.photo && l.art_style) &&
      (!l.photo || !l.style || l.style === 'photo') &&
      (!l.art_style || !l.style || l.style === 'art_style'),
    'Match photo or art_style to the style field.'
  )
  .refine((l) => Buffer.byteLength(JSON.stringify(l)) <= 48000, 'Shorten the layout to 48 KB.');

const colors = (maxItems: number) => opt(arr(str({ pattern: hex }), { maxItems }));
const field = () => opt(str({ minLength: 1, maxLength: 2048 }));
export const layoutParameter = obj(
  {
    background: field(),
    style: opt(oneOf(['photo', 'art_style', 'none'])),
    photo: field(),
    art_style: field(),
    medium: field(),
    lighting: field(),
    aesthetics: field(),
    color_palette: colors(16),
    elements: opt(
      arr(
        obj({
          type: oneOf(['obj', 'text']),
          desc: str({ minLength: 1, maxLength: 2048 }),
          text: opt(
            str({
              description: 'Exact lettering, required only for type text.',
              minLength: 1,
              maxLength: 2048,
            })
          ),
          bbox: arr(int({ minimum: 0, maximum: 1000 }), {
            minItems: 4,
            maxItems: 4,
            description: '[top,left,bottom,right] in 0–1000 units. Top < bottom, left < right.',
          }),
          color_palette: colors(5),
        }),
        { maxItems: 32 }
      )
    ),
  },
  {
    description:
      'Optional Ideogram composition. Use prompt for high_level_description. Place lettering and objects in separate boxes.',
  }
);

export const ideogramSkill = `For ${imageBackend.model}, describe the whole scene in prompt. For typography, posters or exact positioning, pass layout as an object, never JSON in prompt. Choose photo with photo details or art_style with art_style details. Use #RRGGBB palettes. Example: {"prompt":"Cream travel poster with a navy headline over an orange sun","layout":{"style":"art_style","art_style":"screen print","background":"cream paper","elements":[{"type":"text","text":"OSLO","desc":"bold navy sans serif","bbox":[70,100,260,900]},{"type":"obj","desc":"orange sun","bbox":[350,240,870,760],"color_palette":["#F87828"]}]}}. Coordinates are [top,left,bottom,right] from 0 to 1000, measured from the top left. Leave margins and preserve requested spelling.`;
