using System.IO;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace OlhoNoChat.TikTok;

/// <summary>
/// Os emojis do TikTok que chegam no texto como <c>[thanks]</c>, <c>[wow]</c>... O site do TikTok troca esses nomes por
/// imagens que vêm embutidas no código dele (não existe um endereço público de cada imagem), então o app lê do mesmo
/// lugar: a página das lives aponta para o script principal e o "runtime" (que diz o nome de cada pedaço do código);
/// os pedaços que o script principal carrega são procurados até achar a lista (nome → imagem em data URI). Visto em
/// 2026-12-14: 24 emojis num pedaço de ~170 KB, entre 59 candidatos. O app lê sozinho, para pegar os que o TikTok
/// criar (pedido do usuário): o que achou fica guardado na pasta de dados só de reserva (com o pedaço onde estava,
/// tentado primeiro na próxima vez). Ao ligar, a lista guardada vale na hora e o site é lido de novo se ela tem mais de
/// <see cref="Validade"/>; se o TikTok mudar o site e não achar mais, fica a guardada, e sem nada os nomes ficam como texto.
/// <see cref="Mudou"/> avisa cada lista nova.
/// </summary>
public sealed class EmojisDoTikTok
{
    /// <summary>Quanto tempo a lista guardada vale antes de ler o site de novo.</summary>
    public static readonly TimeSpan Validade = TimeSpan.FromDays(1);

    private const string PaginaDasLives = "https://www.tiktok.com/live";
    private const int MaximoDePedacos = 120;

    private static readonly HttpClient Http = new(new SocketsHttpHandler
    {
        UseCookies = false,
        AutomaticDecompression = DecompressionMethods.All,
    })
    {
        Timeout = TimeSpan.FromSeconds(30),
        DefaultRequestHeaders =
        {
            { "User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
        },
    };

    private readonly string _arquivo;
    private bool _comecou;

    public EmojisDoTikTok(string? arquivo = null) =>
        _arquivo = arquivo ?? Path.Combine(InfoDoApp.PastaDeDados, "emojis-do-tiktok.json");

    /// <summary>Os emojis (nome sem colchetes → data URI) que o app tem agora; null antes de ter algum.</summary>
    public IReadOnlyDictionary<string, string>? Atuais { get; private set; }

    /// <summary>Uma lista nova (a guardada ao ligar, ou a lida do site). Pode vir de outra thread.</summary>
    public event Action<IReadOnlyDictionary<string, string>>? Mudou;

    /// <summary>Começa uma vez por execução (as outras chamadas não fazem nada): a guardada na hora, o site se preciso.</summary>
    public void Comecar()
    {
        if (_comecou)
            return;
        _comecou = true;
        _ = Task.Run(CarregarAsync);
    }

    private async Task CarregarAsync()
    {
        Guardado? guardado = LerGuardado();
        if (guardado != null)
            Avisar(guardado.Emojis);
        if (guardado != null && DateTime.UtcNow - guardado.Quando < Validade)
            return;
        try
        {
            if (await ProcurarNoSiteAsync(guardado?.Pedaco) is var (pedaco, emojis))
            {
                Gravar(new Guardado(DateTime.UtcNow, pedaco, emojis));
                if (guardado == null || !Iguais(guardado.Emojis, emojis))
                    Avisar(emojis);
            }
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or IOException)
        {
            // Sem internet ou o TikTok fora: fica com o que estava guardado (lê de novo na próxima vez que o app abrir)
        }
    }

    private void Avisar(IReadOnlyDictionary<string, string> emojis)
    {
        Atuais = emojis;
        Mudou?.Invoke(emojis);
    }

    private static bool Iguais(IReadOnlyDictionary<string, string> a, IReadOnlyDictionary<string, string> b) =>
        a.Count == b.Count && a.All(par => b.TryGetValue(par.Key, out string? valor) && valor == par.Value);

    private static async Task<(string Pedaco, Dictionary<string, string> Emojis)?> ProcurarNoSiteAsync(string? ultimoPedaco)
    {
        string html = await Http.GetStringAsync(PaginaDasLives);
        if (Scripts(html) is not var (raiz, scripts))
            return null;
        string? runtime = scripts.FirstOrDefault(s => s.Contains("runtime", StringComparison.OrdinalIgnoreCase));
        if (runtime == null)
            return null;
        Dictionary<string, string> pedacos = EnderecosDosPedacos(await Http.GetStringAsync(raiz + runtime), raiz);

        // Os pedaços que os scripts principais carregam, o último onde achou primeiro
        var candidatos = new List<string>();
        if (ultimoPedaco != null)
            candidatos.Add(ultimoPedaco);
        foreach (string script in scripts.Where(s => s != runtime && !s.Contains("/lib-", StringComparison.Ordinal)))
            candidatos.AddRange(PedacosCarregados(await Http.GetStringAsync(raiz + script)));

        foreach (string id in candidatos.Distinct().Where(pedacos.ContainsKey).Take(MaximoDePedacos))
        {
            if (Emojis(await Http.GetStringAsync(pedacos[id])) is { } emojis)
                return (id, emojis);
        }
        return null;
    }

    // --- Leitura do código do site (sem rede, testável) -----------------------------------------------------------

    private static readonly Regex ScriptDaPagina =
        new(@"[""'](?:https:)?(//[^""'\s]+?/live_new/)(static/js/[\w.-]+\.js)[""']", RegexOptions.CultureInvariant);

    /// <summary>
    /// Na página das lives: a raiz dos arquivos do site (<c>https://.../live_new/</c>) e os scripts principais
    /// (<c>static/js/....js</c>), na ordem; null se a página não tem nenhum.
    /// </summary>
    public static (string Raiz, List<string> Scripts)? Scripts(string html)
    {
        var achados = ScriptDaPagina.Matches(html);
        if (achados.Count == 0)
            return null;
        string raiz = "https:" + achados[0].Groups[1].Value;
        return (raiz, achados.Where(m => "https:" + m.Groups[1].Value == raiz).Select(m => m.Groups[2].Value).Distinct().ToList());
    }

    private static readonly Regex ObjetoDoRuntime = new(@"\(\{(.*?)\}\)\[e\]", RegexOptions.Singleline | RegexOptions.CultureInvariant);
    private static readonly Regex ParDoRuntime = new(@"""?([\w-]+)""?:""([^""]*)""", RegexOptions.CultureInvariant);

    /// <summary>
    /// No runtime do site, o endereço de cada pedaço: <c>"static/js/async/" + (nome[id] || id) + "." + hash[id] + ".js"</c>
    /// (as duas listas vêm na função <c>.u=</c>).
    /// </summary>
    public static Dictionary<string, string> EnderecosDosPedacos(string runtime, string raiz)
    {
        var enderecos = new Dictionary<string, string>();
        int inicio = runtime.IndexOf(".u=", StringComparison.Ordinal);
        if (inicio < 0)
            return enderecos;
        int fim = runtime.IndexOf(".miniCssF", inicio, StringComparison.Ordinal);
        string trecho = fim > inicio ? runtime[inicio..fim] : runtime[inicio..];
        var objetos = ObjetoDoRuntime.Matches(trecho).Select(m => Pares(m.Groups[1].Value)).ToList();
        if (objetos.Count < 2)
            return enderecos;
        Dictionary<string, string> nomes = objetos[0], hashes = objetos[1];
        foreach (var (id, hash) in hashes)
            enderecos[id] = raiz + "static/js/async/" + nomes.GetValueOrDefault(id, id) + "." + hash + ".js";
        return enderecos;

        static Dictionary<string, string> Pares(string objeto)
        {
            var pares = new Dictionary<string, string>();
            foreach (Match par in ParDoRuntime.Matches(objeto))
                pares.TryAdd(par.Groups[1].Value, par.Groups[2].Value);
            return pares;
        }
    }

    private static readonly Regex CarregaPedaco = new(@"\.e\(""?([\w]+)""?\)", RegexOptions.CultureInvariant);

    /// <summary>Os pedaços que um script carrega (<c>r.e("i3")</c>), na ordem, sem repetir.</summary>
    public static IEnumerable<string> PedacosCarregados(string script) =>
        CarregaPedaco.Matches(script).Select(m => m.Groups[1].Value).Distinct();

    private static readonly Regex ListaDeImagens = new(
        @"(?:[\w$]+:""data:image/(?:png|webp|gif|jpeg);base64,[A-Za-z0-9+/=]+"",?){3,}", RegexOptions.CultureInvariant);
    private static readonly Regex ImagemDaLista = new(
        @"([\w$]+):""(data:image/(?:png|webp|gif|jpeg);base64,[A-Za-z0-9+/=]+)""", RegexOptions.CultureInvariant);

    /// <summary>A lista dos emojis num pedaço do site (a sequência de <c>nome:"data:image..."</c> que tem o "thanks"), ou null.</summary>
    public static Dictionary<string, string>? Emojis(string pedaco)
    {
        foreach (Match lista in ListaDeImagens.Matches(pedaco))
        {
            var emojis = new Dictionary<string, string>();
            foreach (Match imagem in ImagemDaLista.Matches(lista.Value))
                emojis.TryAdd(imagem.Groups[1].Value, imagem.Groups[2].Value);
            if (emojis.ContainsKey("thanks"))
                return emojis;
        }
        return null;
    }

    // --- O que fica guardado ----------------------------------------------------------------------------------------

    private sealed record Guardado(DateTime Quando, string Pedaco, Dictionary<string, string> Emojis);

    private Guardado? LerGuardado()
    {
        try
        {
            return File.Exists(_arquivo) ? JsonSerializer.Deserialize<Guardado>(File.ReadAllText(_arquivo)) is { Emojis.Count: > 0 } g ? g : null : null;
        }
        catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private void Gravar(Guardado guardado)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_arquivo)!);
            File.WriteAllText(_arquivo, JsonSerializer.Serialize(guardado));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            // Sem gravar: na próxima vez lê o site de novo
        }
    }
}
